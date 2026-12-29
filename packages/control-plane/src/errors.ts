/** A file or a folder of the organization configuration is absent or not correct. The text never contains a key. */
export class ConfigurationError extends Error {
  override readonly name = "ConfigurationError";
}
