# 0005 Schema versions

**Status:** accepted (M0). **Requirements:** DAT-2 to DAT-5

**Decision.** `VersionedSchema` keeps all released versions of a format. A writer accepts only the newest version and no unknown field. A reader selects the schema by `schema_version` and changes an earlier version to the newest form in memory.

**Reasons.**
- The event log is permanent, so a new release must read each old event.
- A digest uses the event as it was stored, not the changed form.
- A reader that ignores an unknown event can build an incorrect state. It refuses the full run.

**Result.** A new version needs a new schema and a function from the earlier version. The constructor stops with an error if a version has no reader.
