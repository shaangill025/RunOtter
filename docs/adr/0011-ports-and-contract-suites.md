# 0011 Ports, contract suites, and fakes

**Status:** accepted (M0). **Requirements:** EVT-1, EVT-8, GW-3, GW-9, GW-10, SBX-1, SBX-2, VER-7, GIT-1, GIT-2, IDN-1, IDN-3, ORG-1, ORG-4

**Decisions.**
1. An expected refusal is a value with a reason. An exception is a defect or a failed dependency.
2. A contract suite is data and functions with `node:assert`. It needs no test framework, so each later package can use it.
3. The storage port has two fakes with separate logic: a list of events, and maps with stored text. The same suite and the same generated appends must give the same results. Fakes with one defect each show that the suite finds defects.
4. The storage gives stored data with no change (`unknown`). The reader selects the schema version, so an old event stays readable.
5. The gateway gives the payload of each budget event, and the runtime writes it. The caller gives the day, so no port reads a clock.
6. The Git host port has no operation that merges, closes, or approves. The fakes do these through functions outside the port, as persons do.
7. Fakes are in the entry point `./testing`. Production code cannot import it: the boundary check refuses this.

**Limits.** A fake shows that a contract is possible and consistent. It shows nothing about isolation, a real provider, a real Git host, or durability after a crash. The real implementations must be satisfactory in the same suites, with more cases for these conditions.
