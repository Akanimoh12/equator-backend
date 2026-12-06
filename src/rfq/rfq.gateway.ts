import {
  WebSocketGateway,
  SubscribeMessage,
  MessageBody,
  WebSocketServer,
  ConnectedSocket,
  OnGatewayConnection,
  OnGatewayDisconnect,
  WsException,
} from '@nestjs/websockets';
import { Logger, UsePipes, ValidationPipe } from '@nestjs/common';
import { Server, Socket } from 'socket.io';
import { RfqError, RfqService, RFQRecord } from './rfq.service';
import {
  CreateRfqDto,
  SubmitQuoteDto,
  AcceptQuoteDto,
  EscrowCreatedDto,
  AuthenticateDto,
} from './dto/rfq.dto';

export interface ForwardActivatedNotification {
  contractId: string;
  importer: string;
  marketMaker: string;
  currencyPair: string;
  notionalUsd: string;
  strikeRate: string;
  maturityTimestamp: string;
}

export interface ForwardSettledNotification {
  contractId: string;
  importer: string;
  marketMaker: string;
  currencyPair: string;
  settlementRate: string;
  txHash?: string;
}

const DESK_ROLES = new Set(['desk', 'MARKET_MAKER', 'role:desk']);

export const walletRoom = (address: string) => `wallet:${address}`;
export const DESK_ROOM = 'role:desk';

/**
 * Returns a copy of the RFQ containing only the quotes the given wallet may see:
 * the RFQ owner sees every quote, a desk sees only its own. Prevents competing
 * desks from learning each other's strike/margin (issue #20).
 */
export function scopeRfqForViewer(rfq: RFQRecord, viewer?: string): RFQRecord {
  if (viewer && viewer === rfq.importerAddress) return rfq;
  return { ...rfq, quotes: rfq.quotes.filter((q) => viewer && q.deskAddress === viewer) };
}

/**
 * Error ack for RFQ flows. Expected failures (`RfqError`) carry a stable `code`
 * the client can branch on; anything else is reported generically so internal
 * details (e.g. database errors) are not sent to the client.
 */
export function rfqErrorAck(error: unknown) {
  if (error instanceof RfqError) {
    return { status: 'ERROR' as const, code: error.code, message: error.message };
  }
  return { status: 'ERROR' as const, code: 'INTERNAL_ERROR', message: 'Internal server error' };
}

/**
 * NOTE: Room membership is currently derived from client-supplied wallet
 * addresses (handshake `auth`/`query`, `authenticate`, or the payload's own
 * address). That is spoofable — a client can claim any wallet. Proper
 * signature-based wallet auth (issue #1) must replace this before mainnet.
 */
@WebSocketGateway({
  cors: {
    origin: '*',
  },
  namespace: 'rfq',
})
@UsePipes(
  new ValidationPipe({
    whitelist: true,
    transform: true,
    exceptionFactory: (errors) =>
      new WsException({
        status: 'ERROR',
        message: errors.flatMap((e) => Object.values(e.constraints ?? {})).join('; '),
      }),
  }),
)
export class RfqGateway implements OnGatewayConnection, OnGatewayDisconnect {
  @WebSocketServer()
  server: Server;

  private readonly logger = new Logger(RfqGateway.name);

  constructor(private readonly rfqService: RfqService) {}

  private identify(client: Socket, walletAddress?: string, role?: string) {
    if (walletAddress) {
      client.join(walletRoom(walletAddress));
      if (client.data) client.data.walletAddress = walletAddress;
    }
    if (role && DESK_ROLES.has(role)) {
      client.join(DESK_ROOM);
    }
  }

  handleConnection(client: Socket) {
    const auth = client.handshake.auth || {};
    const query = client.handshake.query || {};

    const walletAddress = (auth.walletAddress || query.walletAddress) as string | undefined;
    const role = (auth.role || query.role) as string | undefined;

    this.identify(client, walletAddress, role);
  }

  handleDisconnect(client: Socket) {
    this.logger.log(`Socket disconnected: ${client.id}`);
  }

  @SubscribeMessage('authenticate')
  handleAuthenticate(@ConnectedSocket() client: Socket, @MessageBody() payload: AuthenticateDto) {
    this.identify(client, payload.walletAddress, payload.role);
    return { status: 'SUCCESS', message: 'Authenticated successfully' };
  }

  @SubscribeMessage('submit_rfq')
  async handleSubmitRfq(@ConnectedSocket() client: Socket, @MessageBody() payload: CreateRfqDto) {
    try {
      this.identify(client, payload.importerAddress);

      const newRfq = await this.rfqService.createRfq(payload);

      // Scoped: new RFQs go only to market makers (it has no quotes yet)
      this.server.to(DESK_ROOM).emit('rfq_broadcast', newRfq);

      return { status: 'SUCCESS', rfq: newRfq };
    } catch (error) {
      this.logger.error('Failed to create RFQ', error instanceof Error ? error.stack : error);
      return { status: 'ERROR', message: (error as Error).message };
    }
  }

  @SubscribeMessage('submit_quote')
  async handleSubmitQuote(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: SubmitQuoteDto,
  ) {
    try {
      this.identify(client, payload.deskAddress, 'desk');

      const result = await this.rfqService.submitQuote(payload);
      const importerAddress = result.rfq.importerAddress;
      const deskAddress = payload.deskAddress;
      const deskView = { ...result, rfq: scopeRfqForViewer(result.rfq, deskAddress) };

      // Scoped: the RFQ owner sees all quotes; the quoting desk sees only its own
      this.server.to(walletRoom(importerAddress)).emit('quote_broadcast', result);
      this.server.to(walletRoom(deskAddress)).emit('quote_broadcast', deskView);

      return { status: 'SUCCESS', result: deskView };
    } catch (error) {
      this.logger.error('Failed to submit quote', error instanceof Error ? error.stack : error);
      return rfqErrorAck(error);
    }
  }

  @SubscribeMessage('accept_quote')
  async handleAcceptQuote(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: AcceptQuoteDto,
  ) {
    try {
      // Trust only the identity bound to this socket (handshake / `authenticate`),
      // never an address in the payload. Still client-asserted until issue #1.
      const callerAddress = client?.data?.walletAddress as string | undefined;
      const result = await this.rfqService.acceptQuote(
        payload.rfqId,
        payload.quoteId,
        callerAddress,
      );

      const importerAddress = result.rfq.importerAddress;
      const deskAddress = result.acceptedQuote.deskAddress;

      // Scoped: matches go only to the two counterparties; the desk does not
      // see the losing quotes.
      this.server.to(walletRoom(importerAddress)).emit('contract_matched', result);
      this.server
        .to(walletRoom(deskAddress))
        .emit('contract_matched', { ...result, rfq: scopeRfqForViewer(result.rfq, deskAddress) });

      return { status: 'SUCCESS', result };
    } catch (error) {
      this.logger.error('Failed to accept quote', error instanceof Error ? error.stack : error);
      return rfqErrorAck(error);
    }
  }

  /** Lists RFQs, with quotes filtered to what the requesting wallet may see. */
  @SubscribeMessage('get_open_rfqs')
  async handleGetOpenRfqs(@ConnectedSocket() client: Socket) {
    const viewer = client?.data?.walletAddress as string | undefined;
    const rfqs = await this.rfqService.getOpenRfqs();
    return rfqs.map((rfq) => scopeRfqForViewer(rfq, viewer));
  }

  /**
   * Relays the on-chain contract ID once the Importer submits `create_forward`,
   * so the matched OTC Desk knows which contract to fund with `fund_desk_margin`.
   * Scoped ONLY to the counterparties; unknown RFQ/quote pairs are rejected.
   */
  @SubscribeMessage('escrow_created')
  async handleEscrowCreated(@MessageBody() payload: EscrowCreatedDto) {
    try {
      const rfq = await this.rfqService.getRfq(payload.rfqId);
      const quote = rfq?.quotes.find((q) => q.id === payload.quoteId);

      if (!rfq || !quote) {
        return {
          status: 'ERROR',
          message: `Quote ${payload.quoteId} not found for RFQ ${payload.rfqId}`,
        };
      }

      this.server
        .to(walletRoom(rfq.importerAddress))
        .to(walletRoom(quote.deskAddress))
        .emit('escrow_created', payload);

      return { status: 'SUCCESS' };
    } catch (error) {
      this.logger.error(
        'Failed to route escrow_created',
        error instanceof Error ? error.stack : error,
      );
      return { status: 'ERROR', message: (error as Error).message };
    }
  }

  /** Indexer push notification: emits `forward_activated` ONLY to the two counterparties. */
  notifyForwardActivated(notification: ForwardActivatedNotification) {
    if (!this.server) return;
    this.server
      .to(walletRoom(notification.importer))
      .to(walletRoom(notification.marketMaker))
      .emit('forward_activated', notification);

    this.logger.log(
      `Notified counterparties of forward_activated for contract #${notification.contractId}`,
    );
  }

  /** Indexer/Relayer push notification: emits `forward_settled` ONLY to the two counterparties. */
  notifyForwardSettled(notification: ForwardSettledNotification) {
    if (!this.server) return;
    this.server
      .to(walletRoom(notification.importer))
      .to(walletRoom(notification.marketMaker))
      .emit('forward_settled', notification);

    this.logger.log(
      `Notified counterparties of forward_settled for contract #${notification.contractId}`,
    );
  }
}
