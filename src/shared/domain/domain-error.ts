/**
 * Base class for errors raised by the domain model.
 *
 * Domain errors describe a broken business rule or a programming mistake
 * (e.g. an invalid state transition). They never describe infrastructure
 * failures, which are handled by the adapters.
 */
export abstract class DomainError extends Error {
  abstract readonly code: string;

  protected constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}
