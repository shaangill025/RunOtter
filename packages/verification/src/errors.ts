/** An argument, a repository, or a configuration file is not correct. The command stops with code 64. */
export class IncorrectInputError extends Error {
  override readonly name = "IncorrectInputError";
}
