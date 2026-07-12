export class RecoveringSerialQueue {
  #tail: Promise<void> = Promise.resolve()

  enqueue<Result>(operation: () => Result | Promise<Result>): Promise<Result> {
    const result = this.#tail
      .catch(() => undefined)
      .then(() => operation())
    this.#tail = result.then(() => undefined, () => undefined)
    return result
  }
}
