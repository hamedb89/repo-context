export class RepoContextError extends Error {
  constructor(message, options = {}) {
    super(message);
    this.name = 'RepoContextError';
    this.code = options.code ?? 'REPO_CONTEXT_ERROR';
    this.data = options.data;
  }
}
