# 0003 RFC 8785 with the `canonicalize` library

**Status:** accepted (M0). **Requirements:** DAT-1

**Decision.** Hash structured data as SHA-256 (`node:crypto`) of its RFC 8785 form. Use the library `canonicalize` 5.1.0 for the form.

**Options.**
- (a) `canonicalize`: Apache-2.0, no dependencies, about 24 kB, a release in September 2026, and an author of the RFC is a contributor.
- (b) Our own code: small, but we must maintain it.

**Result.** Option (a), with a guard in front. The library follows `JSON.stringify`: it drops `undefined`, changes a hole to `null`, and calls `toJSON`. Such a change is silent, so two different values can get the same hash. The guard refuses these values and names their place.

**A limit that is stricter than the RFC.** The guard refuses whole numbers outside the safe range (DAT-1), because `JSON.parse` already lost digits before the hash. The RFC permits these numbers. Thus, the official vectors test the library directly, and other tests show that the guard refuses such values.

**Conformance tests.** The official files, the samples of Appendix B, and generated data in comparison with an independent serializer in `testing/`.
