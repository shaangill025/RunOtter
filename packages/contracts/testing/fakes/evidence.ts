import { type EvidenceItem, type EvidenceMeta, type EvidencePort, hashBytes, zEvidenceItem } from "../../src/index.ts";

export class FakeEvidenceStore implements EvidencePort {
  #items: EvidenceItem[] = [];
  readonly #files = new Map<string, Uint8Array>();

  put(meta: EvidenceMeta, content: Uint8Array): ReturnType<EvidencePort["put"]> {
    const parsed = zEvidenceItem.safeParse({ ...meta, schema_version: 1, content_hash: hashBytes(content), size_bytes: content.length });
    if (!parsed.success) return Promise.resolve({ ok: false, reason: "invalid" });
    const item = parsed.data;
    if (this.#items.some((i) => i.org_id === item.org_id && i.run_id === item.run_id && i.id === item.id))
      return Promise.resolve({ ok: false, reason: "duplicate-id" });
    this.#items.push(item);
    this.#files.set(item.content_hash, content.slice());
    return Promise.resolve({ ok: true, item: { ...item } });
  }

  list(orgId: string, runId: string): Promise<readonly EvidenceItem[]> {
    return Promise.resolve(structuredClone(this.#items.filter((i) => i.org_id === orgId && i.run_id === runId)));
  }

  read(orgId: string, runId: string, evidenceId: string): Promise<Uint8Array | undefined> {
    const item = this.#items.find((i) => i.org_id === orgId && i.run_id === runId && i.id === evidenceId);
    return Promise.resolve(item && this.#files.get(item.content_hash)?.slice());
  }

  removeBefore(orgId: string, time: string): Promise<number> {
    const before = this.#items.length;
    this.#items = this.#items.filter((i) => i.org_id !== orgId || Date.parse(i.created_at) >= Date.parse(time));
    for (const h of [...this.#files.keys()]) if (!this.#items.some((i) => i.content_hash === h)) this.#files.delete(h);
    return Promise.resolve(before - this.#items.length);
  }
}
