# 0004 Money is an integer in micro-dollars and a decimal string in JSON

**Status:** accepted (M0). **Requirements:** DAT-6, DAT-7, DAT-8, GW-3

**Decision.** In code, `bigint` micro-dollars. In stored data, a decimal string, for example `"5000000"`. The limit is the largest signed 64-bit integer, so a database column can keep it.

**Options for the stored form.** (a) A JSON number: easy to read, but RFC 8785 uses doubles, and digits are lost above 9,007,199,254,740,991. (b) A decimal string: RFC 8785 recommends this for large integers. Each amount has one form, so its hash is stable.

**Calculation.** Prices are whole micro-dollars for one million units. The sum of units multiplied by price is exact. One division at the end rounds up. A round up for each part would make the cost depend on how the parts are divided.

**Overflow.** An error. The gateway then does not send the call.
