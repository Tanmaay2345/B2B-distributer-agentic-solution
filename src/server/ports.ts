import type { ExtractionOutput } from "@/domain/extraction";
import type { AllowedMimeType, Batch, OrderDraft } from "@/domain/types";

/** Private document storage (D-012). Implementations must never expose files publicly. */
export interface DocumentStorage {
  put(key: string, bytes: Uint8Array): Promise<void>;
  get(key: string): Promise<Uint8Array>;
}

/** The fields that identify one stored version of a batch. */
export type BatchVersion = Pick<Batch, "revision" | "status" | "updatedAt">;

/** Persistence for batches and orders. */
export interface BatchRepository {
  getBatch(id: string): Promise<Batch | null>;
  listBatches(): Promise<Batch[]>;
  findActiveBySha256(sha256: string): Promise<Batch | null>;
  /**
   * Saves a batch only if its stored revision/status/updatedAt still match `expected`
   * (optimistic concurrency). Returns false on conflict. `orders`, when given, are
   * written in the same atomic step so a batch is never "populated" without its orders.
   */
  saveBatch(batch: Batch, expected: BatchVersion | null, orders?: OrderDraft[]): Promise<boolean>;
  getOrders(ids: string[]): Promise<OrderDraft[]>;
}

export interface ExtractorInput {
  bytes: Uint8Array;
  mimeType: AllowedMimeType;
}

export interface Extractor {
  readonly provider: string;
  readonly model: string | null;
  /** True for canned demo data; the UI must say so prominently. */
  readonly demo: boolean;
  extract(input: ExtractorInput): Promise<ExtractionOutput>;
}

export class ExtractionError extends Error {}
