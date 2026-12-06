import { Test, TestingModule } from '@nestjs/testing';
import { RfqGateway } from './rfq.gateway';
import { RfqError, RfqService } from './rfq.service';

describe('RfqGateway', () => {
  let gateway: RfqGateway;
  let rfqService: jest.Mocked<RfqService>;
  let mockServer: any;

  beforeEach(async () => {
    const mockRfqService = {
      createRfq: jest.fn(),
      submitQuote: jest.fn(),
      acceptQuote: jest.fn(),
      getOpenRfqs: jest.fn(),
      getRfq: jest.fn(),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [RfqGateway, { provide: RfqService, useValue: mockRfqService }],
    }).compile();

    gateway = module.get<RfqGateway>(RfqGateway);
    rfqService = module.get(RfqService);

    // Mock socket.io server with chained .to() support
    const toRooms: string[] = [];
    const serverTo = jest.fn().mockImplementation((room: string) => {
      toRooms.push(room);
      return {
        to: serverTo,
        emit: jest.fn(),
      };
    });

    mockServer = {
      to: serverTo,
      emit: jest.fn(),
    };
    gateway.server = mockServer;
  });

  describe('handleConnection & authenticate', () => {
    it('joins wallet and role:desk rooms on handshake query/auth', () => {
      const mockSocket: any = {
        id: 'socket-1',
        handshake: {
          auth: { walletAddress: 'G_DESK_123', role: 'MARKET_MAKER' },
          query: {},
        },
        join: jest.fn(),
      };

      gateway.handleConnection(mockSocket);

      expect(mockSocket.join).toHaveBeenCalledWith('wallet:G_DESK_123');
      expect(mockSocket.join).toHaveBeenCalledWith('role:desk');
    });

    it('joins wallet room only for importers', () => {
      const mockSocket: any = {
        id: 'socket-2',
        handshake: {
          auth: {},
          query: { walletAddress: 'G_IMPORTER_ABC', role: 'IMPORTER' },
        },
        join: jest.fn(),
      };

      gateway.handleConnection(mockSocket);

      expect(mockSocket.join).toHaveBeenCalledWith('wallet:G_IMPORTER_ABC');
      expect(mockSocket.join).not.toHaveBeenCalledWith('role:desk');
    });

    it('handles explicit authenticate message', () => {
      const mockSocket: any = {
        id: 'socket-3',
        join: jest.fn(),
      };

      const res = gateway.handleAuthenticate(mockSocket, {
        walletAddress: 'G_DESK_XYZ',
        role: 'desk',
      });

      expect(mockSocket.join).toHaveBeenCalledWith('wallet:G_DESK_XYZ');
      expect(mockSocket.join).toHaveBeenCalledWith('role:desk');
      expect(res.status).toBe('SUCCESS');
    });
  });

  describe('handleSubmitRfq', () => {
    it('scopes rfq_broadcast ONLY to role:desk', async () => {
      const mockSocket: any = {
        id: 'socket-importer',
        join: jest.fn(),
      };

      const createdRfq: any = {
        id: 'rfq-1',
        importerAddress: 'G_IMPORTER_1',
        currencyPair: 'NGN/USD',
        notionalUsd: '50000',
        maturityDays: 30,
        status: 'OPEN',
        createdAt: new Date(),
        quotes: [],
      };
      rfqService.createRfq.mockResolvedValue(createdRfq);

      const emitSpy = jest.fn();
      mockServer.to.mockReturnValue({ emit: emitSpy });

      const response = await gateway.handleSubmitRfq(mockSocket, {
        importerAddress: 'G_IMPORTER_1',
        currencyPair: 'NGN/USD',
        notionalUsd: '50000',
        maturityDays: 30,
      });

      expect(mockSocket.join).toHaveBeenCalledWith('wallet:G_IMPORTER_1');
      expect(mockServer.to).toHaveBeenCalledWith('role:desk');
      expect(emitSpy).toHaveBeenCalledWith('rfq_broadcast', createdRfq);
      expect(response.status).toBe('SUCCESS');
    });
  });

  /** Makes server.to(room) return a per-room emit spy, so we can assert what each room received. */
  function captureRoomEmits() {
    const emits: Record<string, jest.Mock> = {};
    mockServer.to.mockImplementation((room: string) => {
      emits[room] = emits[room] ?? jest.fn();
      return { emit: emits[room] };
    });
    return emits;
  }

  describe('handleSubmitQuote', () => {
    it('sends the importer every quote but the quoting desk only its own', async () => {
      const mockSocket: any = { id: 'socket-desk', join: jest.fn(), data: {} };

      const quoteResult: any = {
        rfq: {
          id: 'rfq-1',
          importerAddress: 'G_IMPORTER_1',
          status: 'QUOTED',
          quotes: [
            { id: 'quote-0', deskAddress: 'G_DESK_COMPETITOR', strikeRate: '1540.0000' },
            { id: 'quote-1', deskAddress: 'G_DESK_1', strikeRate: '1550.0000' },
          ],
        },
        quote: { id: 'quote-1', deskAddress: 'G_DESK_1', strikeRate: '1550.0000' },
      };
      rfqService.submitQuote.mockResolvedValue(quoteResult);
      const emits = captureRoomEmits();

      const response = await gateway.handleSubmitQuote(mockSocket, {
        rfqId: 'rfq-1',
        deskAddress: 'G_DESK_1',
        strikeRate: '1550.0000',
        premiumPercent: '2.00',
        deskMarginUsd: '5000.00',
      });

      expect(mockSocket.join).toHaveBeenCalledWith('wallet:G_DESK_1');
      expect(mockSocket.join).toHaveBeenCalledWith('role:desk');
      expect(emits['wallet:G_IMPORTER_1']).toHaveBeenCalledWith('quote_broadcast', quoteResult);

      const deskPayload = emits['wallet:G_DESK_1'].mock.calls[0][1];
      expect(deskPayload.rfq.quotes.map((q: any) => q.deskAddress)).toEqual(['G_DESK_1']);
      expect(mockServer.emit).not.toHaveBeenCalled();
      expect(response.status).toBe('SUCCESS');
      expect((response as any).result.rfq.quotes).toHaveLength(1);
    });
  });

  describe('handleAcceptQuote', () => {
    it('scopes contract_matched to the two counterparties without leaking losing quotes', async () => {
      const mockSocket: any = { id: 'socket-importer', data: { walletAddress: 'G_IMPORTER_1' } };
      const matchResult: any = {
        rfq: {
          id: 'rfq-1',
          importerAddress: 'G_IMPORTER_1',
          status: 'ACCEPTED',
          quotes: [
            { id: 'quote-0', deskAddress: 'G_DESK_COMPETITOR' },
            { id: 'quote-1', deskAddress: 'G_DESK_1' },
          ],
        },
        acceptedQuote: { id: 'quote-1', deskAddress: 'G_DESK_1', status: 'ACCEPTED' },
      };
      rfqService.acceptQuote.mockResolvedValue(matchResult);
      const emits = captureRoomEmits();

      const response = await gateway.handleAcceptQuote(mockSocket, {
        rfqId: 'rfq-1',
        quoteId: 'quote-1',
      });

      expect(emits['wallet:G_IMPORTER_1']).toHaveBeenCalledWith('contract_matched', matchResult);
      const deskPayload = emits['wallet:G_DESK_1'].mock.calls[0][1];
      expect(deskPayload.rfq.quotes.map((q: any) => q.id)).toEqual(['quote-1']);
      expect(Object.keys(emits).sort()).toEqual(['wallet:G_DESK_1', 'wallet:G_IMPORTER_1']);
      expect(response.status).toBe('SUCCESS');
    });

    it("passes the socket's bound wallet, not anything from the payload, as the caller", async () => {
      rfqService.acceptQuote.mockRejectedValue(new RfqError('NOT_RFQ_OWNER', 'nope'));
      const mockSocket: any = { id: 'socket-x', data: { walletAddress: 'G_DESK_1' } };

      await gateway.handleAcceptQuote(mockSocket, {
        rfqId: 'rfq-1',
        quoteId: 'quote-1',
        importerAddress: 'G_IMPORTER_1',
      } as any);

      expect(rfqService.acceptQuote).toHaveBeenCalledWith('rfq-1', 'quote-1', 'G_DESK_1');
    });

    it('returns a coded error ack and emits nothing when acceptance is refused', async () => {
      rfqService.acceptQuote.mockRejectedValue(
        new RfqError('RFQ_NOT_ACCEPTABLE', 'RFQ rfq-1 is not open for acceptance'),
      );
      const emits = captureRoomEmits();

      const response = await gateway.handleAcceptQuote({ id: 's', data: {} } as any, {
        rfqId: 'rfq-1',
        quoteId: 'quote-1',
      });

      expect(response).toEqual({
        status: 'ERROR',
        code: 'RFQ_NOT_ACCEPTABLE',
        message: 'RFQ rfq-1 is not open for acceptance',
      });
      expect(Object.keys(emits)).toHaveLength(0);
    });

    it('does not echo internal error details to the client', async () => {
      rfqService.acceptQuote.mockRejectedValue(new Error('connection to db-host:5432 refused'));

      const response = await gateway.handleAcceptQuote({ id: 's', data: {} } as any, {
        rfqId: 'rfq-1',
        quoteId: 'quote-1',
      });

      expect(response).toEqual({
        status: 'ERROR',
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      });
    });
  });

  describe('handleGetOpenRfqs', () => {
    const rfqs: any[] = [
      {
        id: 'rfq-1',
        importerAddress: 'G_IMPORTER_1',
        quotes: [
          { id: 'q-a', deskAddress: 'G_DESK_A' },
          { id: 'q-b', deskAddress: 'G_DESK_B' },
        ],
      },
    ];

    it('shows a desk only its own quotes', async () => {
      rfqService.getOpenRfqs.mockResolvedValue(rfqs);
      const result = await gateway.handleGetOpenRfqs({
        data: { walletAddress: 'G_DESK_A' },
      } as any);
      expect(result[0].quotes.map((q) => q.id)).toEqual(['q-a']);
    });

    it('shows the RFQ owner every quote', async () => {
      rfqService.getOpenRfqs.mockResolvedValue(rfqs);
      const result = await gateway.handleGetOpenRfqs({
        data: { walletAddress: 'G_IMPORTER_1' },
      } as any);
      expect(result[0].quotes).toHaveLength(2);
    });

    it('hides all quotes from unidentified sockets', async () => {
      rfqService.getOpenRfqs.mockResolvedValue(rfqs);
      const result = await gateway.handleGetOpenRfqs({ data: {} } as any);
      expect(result[0].quotes).toHaveLength(0);
    });
  });

  describe('handleEscrowCreated', () => {
    it('scopes escrow_created to counterparties when RFQ is resolved', async () => {
      const rfq: any = {
        id: 'rfq-1',
        importerAddress: 'G_IMPORTER_1',
        quotes: [{ id: 'quote-1', deskAddress: 'G_DESK_1' }],
      };
      rfqService.getRfq.mockResolvedValue(rfq);

      const emitSpy = jest.fn();
      const secondTo = jest.fn().mockReturnValue({ emit: emitSpy });
      mockServer.to.mockReturnValue({ to: secondTo });

      await gateway.handleEscrowCreated({
        rfqId: 'rfq-1',
        quoteId: 'quote-1',
        contractId: '12345',
        txHash: 'tx_hash_1',
      });

      expect(mockServer.to).toHaveBeenCalledWith('wallet:G_IMPORTER_1');
      expect(secondTo).toHaveBeenCalledWith('wallet:G_DESK_1');
      expect(emitSpy).toHaveBeenCalledWith('escrow_created', expect.any(Object));
    });
  });

  describe('handleEscrowCreated (unknown quote)', () => {
    it('rejects instead of broadcasting to everyone when the RFQ/quote is unknown', async () => {
      rfqService.getRfq.mockResolvedValue(null);
      const response = await gateway.handleEscrowCreated({
        rfqId: 'missing',
        quoteId: 'missing',
        contractId: '1',
        txHash: 'tx',
      });
      expect(response.status).toBe('ERROR');
      expect(mockServer.emit).not.toHaveBeenCalled();
      expect(mockServer.to).not.toHaveBeenCalled();
    });
  });

  describe('Push Notifications', () => {
    it('notifyForwardActivated emits forward_activated to both counterparties', () => {
      const emitSpy = jest.fn();
      const secondTo = jest.fn().mockReturnValue({ emit: emitSpy });
      mockServer.to.mockReturnValue({ to: secondTo });

      const payload = {
        contractId: '101',
        importer: 'G_IMPORTER_1',
        marketMaker: 'G_DESK_1',
        currencyPair: 'NGN/USD',
        notionalUsd: '10000.0000000',
        strikeRate: '1550.0000',
        maturityTimestamp: '2026-06-01T00:00:00.000Z',
      };

      gateway.notifyForwardActivated(payload);

      expect(mockServer.to).toHaveBeenCalledWith('wallet:G_IMPORTER_1');
      expect(secondTo).toHaveBeenCalledWith('wallet:G_DESK_1');
      expect(emitSpy).toHaveBeenCalledWith('forward_activated', payload);
    });

    it('notifyForwardSettled emits forward_settled to both counterparties', () => {
      const emitSpy = jest.fn();
      const secondTo = jest.fn().mockReturnValue({ emit: emitSpy });
      mockServer.to.mockReturnValue({ to: secondTo });

      const payload = {
        contractId: '101',
        importer: 'G_IMPORTER_1',
        marketMaker: 'G_DESK_1',
        currencyPair: 'NGN/USD',
        settlementRate: '1560.5000',
      };

      gateway.notifyForwardSettled(payload);

      expect(mockServer.to).toHaveBeenCalledWith('wallet:G_IMPORTER_1');
      expect(secondTo).toHaveBeenCalledWith('wallet:G_DESK_1');
      expect(emitSpy).toHaveBeenCalledWith('forward_settled', payload);
    });
  });
});
