export class RecoveringSerialQueue {
  #tail: Promise<void> = Promise.resolve()

  enqueue(operation: () => void | Promise<void>): Promise<void> {
    this.#tail = this.#tail
      .catch(() => undefined)
      .then(async () => { await operation() })
    return this.#tail
  }
}
