# 0006 Event contract

**Status:** accepted (M0). **Requirements:** EVT-2, EVT-7, EVT-10, RUN-35, ORG-1

**Decisions.**
1. An event is an envelope and a payload. The type in the envelope selects the payload schema. Each schema refuses unknown fields.
2. A payload with a hash (plan, manifest, configuration, task) is valid only if the hash agrees with the content.
3. The validator refuses a field that does not apply to the scope. A field with no value is absent, not `null`.
4. The digest of `run.finalized` uses the events as they were stored.
5. The first event also contains the repository. A run is a task in one repository, and without it the state cannot be built from the events only (EVT-9). RUN-35 lists it since the review of M0.

**Alternative.** One schema with optional fields for all types: less code, but an invalid event could look valid.
