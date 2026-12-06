import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

export interface RFQPayload {
  importerAddress: string;
  currencyPair: string;
  notionalUsd: string | number;
  maturityDays: number;
}

export interface QuotePayload {
  rfqId: string;
  deskAddress: string;
  strikeRate: string | number;
  premiumPercent: string | number;
  deskMarginUsd: string | number;
}

export interface QuoteRecord {
  id: string;
  rfqId: string;
  deskAddress: string;
  strikeRate: string;
  premiumPercent: string;
  deskMarginUsd: string;
  status: string;
  createdAt: Date;
}

export interface RFQRecord {
  id: string;
  importerAddress: string;
  currencyPair: string;
  notionalUsd: string;
  maturityDays: number;
  status: string;
  createdAt: Date;
  quotes: QuoteRecord[];
}

const rfqWithRelations = Prisma.validator<Prisma.RfqDefaultArgs>()({
  include: { importer: true, quotes: { include: { desk: true } } },
});
type RfqWithRelations = Prisma.RfqGetPayload<typeof rfqWithRelations>;

const quoteWithRelations = Prisma.validator<Prisma.QuoteDefaultArgs>()({
  include: { desk: true },
});
type QuoteWithRelations = Prisma.QuoteGetPayload<typeof quoteWithRelations>;

export function toQuoteRecord(quote: QuoteWithRelations): QuoteRecord {
  return {
    id: quote.id,
    rfqId: quote.rfqId,
    deskAddress: quote.desk.walletAddress,
    strikeRate: quote.strikeRate.toString(),
    premiumPercent: quote.premiumPercent.toString(),
    deskMarginUsd: quote.deskMarginUsd.toString(),
    status: quote.status,
    createdAt: quote.createdAt,
  };
}

export function toRfqRecord(rfq: RfqWithRelations): RFQRecord {
  return {
    id: rfq.id,
    importerAddress: rfq.importer.walletAddress,
    currencyPair: rfq.currencyPair,
    notionalUsd: rfq.notionalUsd.toString(),
    maturityDays: rfq.maturityDays,
    status: rfq.status,
    createdAt: rfq.createdAt,
    quotes: rfq.quotes.map(toQuoteRecord),
  };
}

/** RFQ states in which desks may still submit quotes. */
const QUOTABLE_RFQ_STATUSES = ['OPEN', 'QUOTED'];

export type RfqErrorCode =
  | 'UNAUTHENTICATED'
  | 'RFQ_NOT_FOUND'
  | 'NOT_RFQ_OWNER'
  | 'RFQ_NOT_QUOTABLE'
  | 'RFQ_NOT_ACCEPTABLE'
  | 'QUOTE_NOT_ACCEPTABLE';

/**
 * Expected, client-facing RFQ failure. The gateway returns `code` and `message`
 * in the error ack; any other error is treated as internal and not echoed.
 */
export class RfqError extends Error {
  constructor(
    readonly code: RfqErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'RfqError';
  }
}

@Injectable()
export class RfqService {
  constructor(private readonly prisma: PrismaService) {}

  private upsertUser(walletAddress: string, role: 'IMPORTER' | 'MARKET_MAKER') {
    return this.prisma.user.upsert({
      where: { walletAddress },
      update: {},
      create: { walletAddress, role },
    });
  }

  async createRfq(payload: RFQPayload): Promise<RFQRecord> {
    const importer = await this.upsertUser(payload.importerAddress, 'IMPORTER');

    const rfq = await this.prisma.rfq.create({
      data: {
        importerId: importer.id,
        currencyPair: payload.currencyPair,
        notionalUsd: new Prisma.Decimal(payload.notionalUsd.toString()),
        maturityDays: payload.maturityDays,
        status: 'OPEN',
      },
      ...rfqWithRelations,
    });

    return toRfqRecord(rfq);
  }

  async submitQuote(payload: QuotePayload): Promise<{ rfq: RFQRecord; quote: QuoteRecord }> {
    const existingRfq = await this.prisma.rfq.findUnique({ where: { id: payload.rfqId } });
    if (!existingRfq) throw new RfqError('RFQ_NOT_FOUND', `RFQ ${payload.rfqId} not found`);
    if (!QUOTABLE_RFQ_STATUSES.includes(existingRfq.status)) {
      throw new RfqError(
        'RFQ_NOT_QUOTABLE',
        `RFQ ${payload.rfqId} is ${existingRfq.status} and no longer accepts quotes`,
      );
    }

    const desk = await this.upsertUser(payload.deskAddress, 'MARKET_MAKER');

    return this.prisma.$transaction(async (tx) => {
      // Conditional update: fails if the RFQ was accepted/expired since the read above.
      const { count } = await tx.rfq.updateMany({
        where: { id: payload.rfqId, status: { in: QUOTABLE_RFQ_STATUSES } },
        data: { status: 'QUOTED' },
      });
      if (count !== 1) {
        throw new RfqError('RFQ_NOT_QUOTABLE', `RFQ ${payload.rfqId} no longer accepts quotes`);
      }

      const quote = await tx.quote.create({
        data: {
          rfqId: payload.rfqId,
          deskId: desk.id,
          strikeRate: new Prisma.Decimal(payload.strikeRate.toString()),
          premiumPercent: new Prisma.Decimal(payload.premiumPercent.toString()),
          deskMarginUsd: new Prisma.Decimal(payload.deskMarginUsd.toString()),
          status: 'PENDING',
        },
        ...quoteWithRelations,
      });

      const rfq = await tx.rfq.findUniqueOrThrow({
        where: { id: payload.rfqId },
        ...rfqWithRelations,
      });

      return { rfq: toRfqRecord(rfq), quote: toQuoteRecord(quote) };
    });
  }

  /**
   * Accepts one quote on behalf of the RFQ owner. Runs in a single transaction
   * with conditional updates so an RFQ can only be accepted once, only from the
   * QUOTED state, and only one quote can win; all other pending quotes are rejected.
   */
  async acceptQuote(
    rfqId: string,
    quoteId: string,
    callerAddress: string | undefined,
  ): Promise<{ rfq: RFQRecord; acceptedQuote: QuoteRecord }> {
    if (!callerAddress) {
      throw new RfqError('UNAUTHENTICATED', 'Identify your wallet before accepting a quote');
    }

    return this.prisma.$transaction(async (tx) => {
      const existingRfq = await tx.rfq.findUnique({
        where: { id: rfqId },
        include: { importer: true },
      });
      if (!existingRfq) throw new RfqError('RFQ_NOT_FOUND', `RFQ ${rfqId} not found`);
      if (existingRfq.importer.walletAddress !== callerAddress) {
        throw new RfqError(
          'NOT_RFQ_OWNER',
          `Only the RFQ owner can accept quotes for RFQ ${rfqId}`,
        );
      }

      const rfqUpdate = await tx.rfq.updateMany({
        where: { id: rfqId, status: 'QUOTED' },
        data: { status: 'ACCEPTED' },
      });
      if (rfqUpdate.count !== 1) {
        throw new RfqError('RFQ_NOT_ACCEPTABLE', `RFQ ${rfqId} is not open for acceptance`);
      }

      const quoteUpdate = await tx.quote.updateMany({
        where: { id: quoteId, rfqId, status: 'PENDING' },
        data: { status: 'ACCEPTED' },
      });
      if (quoteUpdate.count !== 1) {
        throw new RfqError(
          'QUOTE_NOT_ACCEPTABLE',
          `Quote ${quoteId} not found or not pending for RFQ ${rfqId}`,
        );
      }

      await tx.quote.updateMany({
        where: { rfqId, id: { not: quoteId }, status: 'PENDING' },
        data: { status: 'REJECTED' },
      });

      const rfq = await tx.rfq.findUniqueOrThrow({ where: { id: rfqId }, ...rfqWithRelations });
      const acceptedQuote = rfq.quotes.find((q) => q.id === quoteId);
      if (!acceptedQuote) throw new Error(`Accepted quote ${quoteId} missing after update`);

      return { rfq: toRfqRecord(rfq), acceptedQuote: toQuoteRecord(acceptedQuote) };
    });
  }

  async getOpenRfqs(): Promise<RFQRecord[]> {
    const rfqs = await this.prisma.rfq.findMany({
      ...rfqWithRelations,
      orderBy: { createdAt: 'desc' },
    });
    return rfqs.map(toRfqRecord);
  }

  async getRfq(id: string): Promise<RFQRecord | null> {
    const rfq = await this.prisma.rfq.findUnique({ where: { id }, ...rfqWithRelations });
    return rfq ? toRfqRecord(rfq) : null;
  }
}
