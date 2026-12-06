import { Test, TestingModule } from '@nestjs/testing';
import { RfqError, RfqService, toQuoteRecord, toRfqRecord } from './rfq.service';
import { PrismaService } from '../prisma/prisma.service';
import { Prisma } from '@prisma/client';

describe('RfqService', () => {
  let service: RfqService;
  let prisma: any;

  const mockImporter = {
    id: 'user-importer-1',
    walletAddress: 'G_IMPORTER_111',
    role: 'IMPORTER',
    companyName: 'Importer Co',
    createdAt: new Date(),
  };

  const mockDesk = {
    id: 'user-desk-1',
    walletAddress: 'G_DESK_999',
    role: 'MARKET_MAKER',
    companyName: 'Desk MM',
    createdAt: new Date(),
  };

  const mockRfq = {
    id: 'rfq-uuid-1',
    importerId: mockImporter.id,
    importer: mockImporter,
    currencyPair: 'NGN/USD',
    notionalUsd: new Prisma.Decimal('100000.50'),
    maturityDays: 60,
    status: 'OPEN',
    createdAt: new Date('2026-01-01T00:00:00Z'),
    quotes: [],
  };

  const mockQuote = {
    id: 'quote-uuid-1',
    rfqId: mockRfq.id,
    deskId: mockDesk.id,
    desk: mockDesk,
    strikeRate: new Prisma.Decimal('1550.2500'),
    premiumPercent: new Prisma.Decimal('2.50'),
    deskMarginUsd: new Prisma.Decimal('15000.00'),
    status: 'PENDING',
    createdAt: new Date('2026-01-01T01:00:00Z'),
  };

  beforeEach(async () => {
    prisma = {
      user: {
        upsert: jest.fn(),
      },
      rfq: {
        create: jest.fn(),
        updateMany: jest.fn(),
        findUnique: jest.fn(),
        findUniqueOrThrow: jest.fn(),
        findMany: jest.fn(),
      },
      quote: {
        create: jest.fn(),
        updateMany: jest.fn(),
      },
    };
    // Interactive transactions run the callback against the same mocked client
    prisma.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(prisma));

    const module: TestingModule = await Test.createTestingModule({
      providers: [RfqService, { provide: PrismaService, useValue: prisma }],
    }).compile();

    service = module.get<RfqService>(RfqService);
  });

  describe('Record Serializers', () => {
    it('toQuoteRecord serializes Decimal fields as strings', () => {
      const record = toQuoteRecord(mockQuote as any);
      expect(record.id).toBe('quote-uuid-1');
      expect(record.deskAddress).toBe('G_DESK_999');
      expect(record.strikeRate).toBe('1550.25');
      expect(record.premiumPercent).toBe('2.5');
      expect(record.deskMarginUsd).toBe('15000');
    });

    it('toRfqRecord serializes notionalUsd as string and includes serialized quotes', () => {
      const rfqWithQuote = { ...mockRfq, quotes: [mockQuote] };
      const record = toRfqRecord(rfqWithQuote as any);
      expect(record.id).toBe('rfq-uuid-1');
      expect(record.importerAddress).toBe('G_IMPORTER_111');
      expect(record.notionalUsd).toBe('100000.5');
      expect(record.quotes).toHaveLength(1);
      expect(record.quotes[0].strikeRate).toBe('1550.25');
    });
  });

  describe('createRfq', () => {
    it('upserts the importer and creates an RFQ with status OPEN', async () => {
      prisma.user.upsert.mockResolvedValue(mockImporter);
      prisma.rfq.create.mockResolvedValue(mockRfq);

      const payload = {
        importerAddress: 'G_IMPORTER_111',
        currencyPair: 'NGN/USD',
        notionalUsd: '100000.50',
        maturityDays: 60,
      };

      const result = await service.createRfq(payload);

      expect(prisma.user.upsert).toHaveBeenCalledWith({
        where: { walletAddress: 'G_IMPORTER_111' },
        update: {},
        create: { walletAddress: 'G_IMPORTER_111', role: 'IMPORTER' },
      });
      expect(prisma.rfq.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            importerId: mockImporter.id,
            currencyPair: 'NGN/USD',
            notionalUsd: new Prisma.Decimal('100000.50'),
            maturityDays: 60,
            status: 'OPEN',
          },
        }),
      );
      expect(result.status).toBe('OPEN');
      expect(result.notionalUsd).toBe('100000.5');
    });
  });

  describe('submitQuote', () => {
    const payload = {
      rfqId: mockRfq.id,
      deskAddress: 'G_DESK_999',
      strikeRate: '1550.2500',
      premiumPercent: '2.50',
      deskMarginUsd: '15000.00',
    };

    it('throws RFQ_NOT_FOUND if RFQ is not found', async () => {
      prisma.rfq.findUnique.mockResolvedValue(null);

      const err = await service.submitQuote({ ...payload, rfqId: 'non-existent' }).catch((e) => e);
      expect(err).toBeInstanceOf(RfqError);
      expect(err.code).toBe('RFQ_NOT_FOUND');
      expect(err.message).toBe('RFQ non-existent not found');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it.each(['ACCEPTED', 'EXPIRED'])('rejects quotes on a %s RFQ', async (status) => {
      prisma.rfq.findUnique.mockResolvedValue({ ...mockRfq, status });

      await expect(service.submitQuote(payload)).rejects.toMatchObject({
        code: 'RFQ_NOT_QUOTABLE',
      });
      expect(prisma.quote.create).not.toHaveBeenCalled();
    });

    it('rejects if the RFQ was accepted between the read and the conditional update', async () => {
      prisma.rfq.findUnique.mockResolvedValue({ ...mockRfq, status: 'QUOTED' });
      prisma.user.upsert.mockResolvedValue(mockDesk);
      prisma.rfq.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.submitQuote(payload)).rejects.toMatchObject({
        code: 'RFQ_NOT_QUOTABLE',
      });
      expect(prisma.quote.create).not.toHaveBeenCalled();
    });

    it('creates quote with PENDING status and transitions RFQ to QUOTED in one transaction', async () => {
      prisma.rfq.findUnique.mockResolvedValue(mockRfq);
      prisma.user.upsert.mockResolvedValue(mockDesk);
      prisma.rfq.updateMany.mockResolvedValue({ count: 1 });
      prisma.quote.create.mockResolvedValue(mockQuote);
      prisma.rfq.findUniqueOrThrow.mockResolvedValue({
        ...mockRfq,
        status: 'QUOTED',
        quotes: [mockQuote],
      });

      const result = await service.submitQuote(payload);

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.rfq.updateMany).toHaveBeenCalledWith({
        where: { id: mockRfq.id, status: { in: ['OPEN', 'QUOTED'] } },
        data: { status: 'QUOTED' },
      });
      expect(prisma.quote.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            rfqId: mockRfq.id,
            deskId: mockDesk.id,
            strikeRate: new Prisma.Decimal('1550.2500'),
            premiumPercent: new Prisma.Decimal('2.50'),
            deskMarginUsd: new Prisma.Decimal('15000.00'),
            status: 'PENDING',
          },
        }),
      );
      expect(result.rfq.status).toBe('QUOTED');
      expect(result.quote.status).toBe('PENDING');
      expect(result.quote.strikeRate).toBe('1550.25');
    });
  });

  describe('acceptQuote', () => {
    const quotedRfq = { ...mockRfq, status: 'QUOTED' };
    const otherQuote = { ...mockQuote, id: 'quote-uuid-2' };

    const expectCode = async (promise: Promise<unknown>, code: string) => {
      const err = await promise.then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(RfqError);
      expect((err as RfqError).code).toBe(code);
    };

    it('rejects an unidentified caller before touching the database', async () => {
      await expectCode(service.acceptQuote(mockRfq.id, mockQuote.id, undefined), 'UNAUTHENTICATED');
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('throws RFQ_NOT_FOUND for an unknown RFQ', async () => {
      prisma.rfq.findUnique.mockResolvedValue(null);
      await expectCode(service.acceptQuote('rfq-x', 'quote-1', 'G_IMPORTER_111'), 'RFQ_NOT_FOUND');
    });

    it('rejects callers other than the RFQ importer without writing', async () => {
      prisma.rfq.findUnique.mockResolvedValue(quotedRfq);
      await expectCode(
        service.acceptQuote(mockRfq.id, mockQuote.id, 'G_DESK_999'),
        'NOT_RFQ_OWNER',
      );
      expect(prisma.rfq.updateMany).not.toHaveBeenCalled();
      expect(prisma.quote.updateMany).not.toHaveBeenCalled();
    });

    it('rejects when the RFQ is no longer QUOTED (already accepted / expired / lost race)', async () => {
      prisma.rfq.findUnique.mockResolvedValue({ ...mockRfq, status: 'ACCEPTED' });
      prisma.rfq.updateMany.mockResolvedValue({ count: 0 });

      await expectCode(
        service.acceptQuote(mockRfq.id, mockQuote.id, 'G_IMPORTER_111'),
        'RFQ_NOT_ACCEPTABLE',
      );
      expect(prisma.rfq.updateMany).toHaveBeenCalledWith({
        where: { id: mockRfq.id, status: 'QUOTED' },
        data: { status: 'ACCEPTED' },
      });
      expect(prisma.quote.updateMany).not.toHaveBeenCalled();
    });

    it('rejects a quote that is not PENDING or belongs to another RFQ', async () => {
      prisma.rfq.findUnique.mockResolvedValue(quotedRfq);
      prisma.rfq.updateMany.mockResolvedValue({ count: 1 });
      prisma.quote.updateMany.mockResolvedValue({ count: 0 });

      await expectCode(
        service.acceptQuote(mockRfq.id, 'quote-of-other-rfq', 'G_IMPORTER_111'),
        'QUOTE_NOT_ACCEPTABLE',
      );
      expect(prisma.quote.updateMany).toHaveBeenCalledWith({
        where: { id: 'quote-of-other-rfq', rfqId: mockRfq.id, status: 'PENDING' },
        data: { status: 'ACCEPTED' },
      });
      // Thrown inside $transaction, so the RFQ status update is rolled back
      expect(prisma.quote.updateMany).toHaveBeenCalledTimes(1);
    });

    it('accepts the quote, rejects the other pending quotes and returns the updated RFQ', async () => {
      prisma.rfq.findUnique.mockResolvedValue(quotedRfq);
      prisma.rfq.updateMany.mockResolvedValue({ count: 1 });
      prisma.quote.updateMany.mockResolvedValue({ count: 1 });
      prisma.rfq.findUniqueOrThrow.mockResolvedValue({
        ...mockRfq,
        status: 'ACCEPTED',
        quotes: [
          { ...mockQuote, status: 'ACCEPTED' },
          { ...otherQuote, status: 'REJECTED' },
        ],
      });

      const result = await service.acceptQuote(mockRfq.id, mockQuote.id, 'G_IMPORTER_111');

      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.quote.updateMany).toHaveBeenNthCalledWith(2, {
        where: { rfqId: mockRfq.id, id: { not: mockQuote.id }, status: 'PENDING' },
        data: { status: 'REJECTED' },
      });
      expect(result.rfq.status).toBe('ACCEPTED');
      expect(result.acceptedQuote.id).toBe(mockQuote.id);
      expect(result.acceptedQuote.status).toBe('ACCEPTED');
      expect(result.rfq.quotes.map((q) => q.status)).toEqual(['ACCEPTED', 'REJECTED']);
    });
  });

  describe('getOpenRfqs and getRfq', () => {
    it('retrieves and formats open RFQs', async () => {
      prisma.rfq.findMany.mockResolvedValue([mockRfq]);
      const list = await service.getOpenRfqs();
      expect(list).toHaveLength(1);
      expect(list[0].id).toBe(mockRfq.id);
    });

    it('retrieves single RFQ by ID or returns null', async () => {
      prisma.rfq.findUnique.mockResolvedValue(mockRfq);
      const item = await service.getRfq(mockRfq.id);
      expect(item?.id).toBe(mockRfq.id);

      prisma.rfq.findUnique.mockResolvedValue(null);
      const missing = await service.getRfq('none');
      expect(missing).toBeNull();
    });
  });
});
