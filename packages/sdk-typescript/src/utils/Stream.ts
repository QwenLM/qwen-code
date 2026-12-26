export const QUEUE_COMPACTION_FLOOR = 1024;

export class Stream<T> implements AsyncIterable<T> {
  private returned: (() => void) | undefined;
  private queue: Array<T | undefined> = [];
  private queueHead = 0;
  private readResolve: ((result: IteratorResult<T>) => void) | undefined;
  private readReject: ((error: Error) => void) | undefined;
  private isDone = false;
  hasError: Error | undefined;
  private started = false;

  constructor(returned?: () => void) {
    this.returned = returned;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    if (this.started) {
      throw new Error('Stream can only be iterated once');
    }
    this.started = true;
    return this;
  }

  async next(): Promise<IteratorResult<T>> {
    if (this.queueHead < this.queue.length) {
      const value = this.queue[this.queueHead] as T;
      this.queue[this.queueHead++] = undefined;
      if (this.queueHead === this.queue.length) {
        this.queue = [];
        this.queueHead = 0;
      } else if (
        this.queueHead >= QUEUE_COMPACTION_FLOOR &&
        this.queueHead * 2 >= this.queue.length
      ) {
        this.queue = this.queue.slice(this.queueHead);
        this.queueHead = 0;
      }
      return Promise.resolve({
        done: false,
        value,
      });
    }
    if (this.hasError) {
      return Promise.reject(this.hasError);
    }
    if (this.isDone) {
      return Promise.resolve({ done: true, value: undefined });
    }
    return new Promise<IteratorResult<T>>((resolve, reject) => {
      this.readResolve = resolve;
      this.readReject = reject;
    });
  }

  enqueue(value: T): void {
    if (this.readResolve) {
      const resolve = this.readResolve;
      this.readResolve = undefined;
      this.readReject = undefined;
      resolve({ done: false, value });
    } else {
      this.queue.push(value);
    }
  }

  done(): void {
    this.isDone = true;
    if (this.readResolve) {
      const resolve = this.readResolve;
      this.readResolve = undefined;
      this.readReject = undefined;
      resolve({ done: true, value: undefined });
    }
  }

  error(error: Error): void {
    this.hasError = error;
    if (this.readReject) {
      const reject = this.readReject;
      this.readResolve = undefined;
      this.readReject = undefined;
      reject(error);
    }
  }

  return(): Promise<IteratorResult<T>> {
    this.isDone = true;
    // Settle any pending next() promise so awaiters don't hang forever.
    if (this.readResolve) {
      const resolve = this.readResolve;
      this.readResolve = undefined;
      this.readReject = undefined;
      resolve({ done: true, value: undefined });
    }
    if (this.returned) {
      this.returned();
    }
    return Promise.resolve({ done: true, value: undefined });
  }
}
