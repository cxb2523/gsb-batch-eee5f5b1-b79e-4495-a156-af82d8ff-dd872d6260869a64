import { glMatrix, vec3 } from 'gl-matrix';
import { firstValueFrom, fromEvent, Observable, race, throwError } from 'rxjs';
import { filter, map, switchMap } from 'rxjs/operators';

import {
  createDisc,
  createGrid,
  createNDCGrid,
  createPlane,
  createQuad,
} from '../graphics';

export interface ThreadWorkerProcedure<I, O> {
  (input: I): O;
}

interface ThreadWorkerResponse<O> {
  id: number;
  result: O;
}

export class ThreadWorker<I = unknown, O = unknown> {
  private static readonly globals = new Map<string, string>();
  private readonly thread: Worker;
  private readonly message$: Observable<ThreadWorkerResponse<O>>;
  private readonly error$: Observable<any>;
  private requestId = 0;

  constructor(private readonly procedure: ThreadWorkerProcedure<I, O>) {
    this.thread = this.createThread();
    this.message$ = fromEvent<MessageEvent<ThreadWorkerResponse<O>>>(
      this.thread,
      'message'
    ).pipe(map((m) => m.data));
    this.error$ = fromEvent(this.thread, 'error').pipe(
      switchMap((e) => throwError(() => e))
    );
  }

  public static registerGlobal<T>(name: string, value: T) {
    const isFunction = (value: any): value is Function =>
      typeof value === 'function';
    const isNative = (fn: Function) => /\[native code\]/.test(fn.toString());
    const replacer = (key: string, value: any) => {
      if (isFunction(value)) {
        if (isNative(value)) {
          return `<<${value.name}>>`;
        }
        return `<<${value}>>`;
      }
      return value;
    };
    const escape = (str: string) =>
      str
        .replace(/\\n/g, '\n')
        .replace(/\\r/g, '\r')
        .replace(/\\/g, '')
        .replace(/["']<<|>>['"]/g, '');

    const expr = escape(JSON.stringify(value, replacer, 2));
    this.globals.set(name, expr);
  }

  public process(input: I): Promise<O> {
    const id = ++this.requestId;
    this.thread.postMessage({ id, input });
    return firstValueFrom(
      race(
        this.message$.pipe(
          filter((m) => m.id === id),
          map((m) => m.result)
        ),
        this.error$
      )
    );
  }

  public release(): void {
    this.thread.terminate();
  }

  private createThread() {
    const globals = Array.from(ThreadWorker.globals.entries())
      .map(([name, fn]) => `const ${name} = ${fn.toString()}`)
      .join(';\n');
    const fn = this.procedure.toString();

    const content = `${globals};
      self.addEventListener('message', (e) => {
        try {
          const result = (${fn})(e.data.input);
          self.postMessage({ id: e.data.id, result: result });
        } catch (e) {
          console.warn('ThreadWorker: ', e);
        }
      });
    `;
    const blob = new Blob([content], { type: 'application/javascript' });
    const url = URL.createObjectURL(blob);
    return new Worker(url);
  }
}

export const registerWorkerGlobals = () => {
  ThreadWorker.registerGlobal('glMatrix', {
    ...glMatrix,
    RANDOM: () => Math.random(),
  });
  ThreadWorker.registerGlobal('vec3', vec3);
  ThreadWorker.registerGlobal('createGrid', createGrid);
  ThreadWorker.registerGlobal('createQuad', createQuad);
  ThreadWorker.registerGlobal('createPlane', createPlane);
  ThreadWorker.registerGlobal('createDisc', createDisc);
  ThreadWorker.registerGlobal('createNDCGrid', createNDCGrid);
};
