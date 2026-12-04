/** Instance-level flag flipped at the start of a graceful shutdown, before consumers stop. */
export class Readiness {
  private accepting = true;

  isAccepting(): boolean {
    return this.accepting;
  }

  stopAccepting(): void {
    this.accepting = false;
  }
}
