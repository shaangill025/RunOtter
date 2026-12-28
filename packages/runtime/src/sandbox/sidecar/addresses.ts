// @req SBX-3
// This folder operates in the sidecar container: it imports only node modules and its own files.
import { BlockList, isIP } from "node:net";

const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24],
  ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
  // A public address that is the host service of Azure for each virtual machine.
  ["168.63.129.16", 32],
] as const) blocked.addSubnet(net, bits, "ipv4");
// For IPv6 the rule is the reverse: only the global range, without the parts that contain a different address or no host.
const global6 = new BlockList(), special6 = new BlockList();
global6.addSubnet("2000::", 3, "ipv6");
for (const [net, bits] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) special6.addSubnet(net, bits, "ipv6");

/** False for an address that is private, local, link-local, multicast, reserved, or a metadata service, and for each other text. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, "ipv4");
  // `check` of an IPv4 address in an IPv6 form depends on the version of Node.js. Outside 2000::/3, each form is refused.
  return family === 6 && !address.includes("%") && global6.check(address, "ipv6") && !special6.check(address, "ipv6");
}
