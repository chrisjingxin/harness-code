/**
 * 零依赖确定性属性测试引擎（支持固定种子复现与自动最小反例缩减 Shrink）。
 */

export interface Shrinkable<T> {
  readonly value: T
  shrink(): Iterable<Shrinkable<T>>
}

export interface Arbitrary<T> {
  generate(rng: Rng): Shrinkable<T>
}

export interface Rng {
  next(): number
  int(min: number, max: number): number
}

export function createRng(seed: number): Rng {
  let state = seed >>> 0
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1))
  return { next, int }
}

function shrinkInt(value: number, min: number): Shrinkable<number> {
  return {
    value,
    *shrink() {
      if (value === min) return
      const target = min <= 0 && value >= 0 ? 0 : min
      if (target !== value) yield shrinkInt(target, min)
      let cur = value
      while (Math.abs(cur - target) > 1) {
        const half = target + Math.trunc((cur - target) / 2)
        if (half !== cur && half >= min) yield shrinkInt(half, min)
        cur = half
      }
      const step = value > target ? value - 1 : value + 1
      if (step !== value && step >= min) yield shrinkInt(step, min)
    },
  }
}

function shrinkString(value: string, minLength: number): Shrinkable<string> {
  return {
    value,
    *shrink() {
      if (value.length <= minLength) return
      if (minLength === 0) yield shrinkString("", 0)
      if (value.length > minLength + 1) {
        const half = Math.max(minLength, Math.floor(value.length / 2))
        yield shrinkString(value.slice(0, half), minLength)
        yield shrinkString(value.slice(value.length - half), minLength)
      }
      if (value.length - 1 >= minLength) {
        yield shrinkString(value.slice(0, -1), minLength)
      }
    },
  }
}

function shrinkArray<T>(items: Shrinkable<T>[], minLength: number): Shrinkable<T[]> {
  return {
    value: items.map(x => x.value),
    *shrink() {
      if (items.length > minLength) {
        if (minLength === 0) yield shrinkArray([], 0)
        if (items.length > minLength + 1) {
          const mid = Math.max(minLength, Math.floor(items.length / 2))
          yield shrinkArray(items.slice(0, mid), minLength)
          yield shrinkArray(items.slice(items.length - mid), minLength)
        }
        for (let i = 0; i < items.length; i++) {
          const next = [...items.slice(0, i), ...items.slice(i + 1)]
          if (next.length >= minLength) yield shrinkArray(next, minLength)
        }
      }
      for (let i = 0; i < items.length; i++) {
        for (const shrunkItem of items[i]!.shrink()) {
          const next = [...items.slice(0, i), shrunkItem, ...items.slice(i + 1)]
          yield shrinkArray(next, minLength)
        }
      }
    },
  }
}

export const fc = {
  boolean(): Arbitrary<boolean> {
    return {
      generate(rng) {
        const v = rng.next() >= 0.5
        return {
          value: v,
          *shrink() {
            if (v) yield { value: false, *shrink() {} }
          },
        }
      },
    }
  },
  integer(min: number, max: number): Arbitrary<number> {
    return {
      generate(rng) {
        return shrinkInt(rng.int(min, max), min)
      },
    }
  },
  constant<T>(value: T): Arbitrary<T> {
    return { generate: () => ({ value, *shrink() {} }) }
  },
  constantFrom<T>(...values: readonly T[]): Arbitrary<T> {
    return {
      generate(rng) {
        const idx = rng.int(0, values.length - 1)
        const v = values[idx]!
        return {
          value: v,
          *shrink() {
            if (idx > 0) yield { value: values[0]!, *shrink() {} }
          },
        }
      },
    }
  },
  string(opts: { minLength?: number; maxLength?: number; alphabet?: string } = {}): Arbitrary<string> {
    const min = opts.minLength ?? 0
    const max = opts.maxLength ?? 32
    const chars = opts.alphabet ?? "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-./ \n"
    return {
      generate(rng) {
        const len = rng.int(min, max)
        let out = ""
        for (let i = 0; i < len; i++) out += chars[rng.int(0, chars.length - 1)]!
        return shrinkString(out, min)
      },
    }
  },
  unicodeString(opts: { minLength?: number; maxLength?: number } = {}): Arbitrary<string> {
    const pool = ["a", "Z", "0", "_", " ", "\n", "中", "文", "测", "试", "😀", "🚀", "é", "Ω", "\u200d"]
    const min = opts.minLength ?? 0
    const max = opts.maxLength ?? 24
    return {
      generate(rng) {
        const len = rng.int(min, max)
        let out = ""
        for (let i = 0; i < len; i++) out += pool[rng.int(0, pool.length - 1)]!
        return shrinkString(out, min)
      },
    }
  },
  array<T>(arb: Arbitrary<T>, opts: { minLength?: number; maxLength?: number } = {}): Arbitrary<T[]> {
    const min = opts.minLength ?? 0
    const max = opts.maxLength ?? 16
    return {
      generate(rng) {
        const len = rng.int(min, max)
        const items = Array.from({ length: len }, () => arb.generate(rng))
        return shrinkArray(items, min)
      },
    }
  },
  oneOf<T>(...arbs: readonly Arbitrary<T>[]): Arbitrary<T> {
    return {
      generate(rng) {
        return arbs[rng.int(0, arbs.length - 1)]!.generate(rng)
      },
    }
  },
  record<T extends Record<string, unknown>>(shape: { [K in keyof T]: Arbitrary<T[K]> }): Arbitrary<T> {
    const keys = Object.keys(shape) as (keyof T)[]
    return {
      generate(rng) {
        const entries = {} as { [K in keyof T]: Shrinkable<T[K]> }
        for (const k of keys) entries[k] = shape[k].generate(rng)
        const build = (cur: { [K in keyof T]: Shrinkable<T[K]> }): Shrinkable<T> => {
          const val = {} as T
          for (const k of keys) val[k] = cur[k].value
          return {
            value: val,
            *shrink() {
              for (const k of keys) {
                for (const s of cur[k].shrink()) {
                  yield build({ ...cur, [k]: s })
                }
              }
            },
          }
        }
        return build(entries)
      },
    }
  },
  map<A, B>(arb: Arbitrary<A>, fn: (a: A) => B): Arbitrary<B> {
    return {
      generate(rng) {
        const wrap = (s: Shrinkable<A>): Shrinkable<B> => ({
          value: fn(s.value),
          *shrink() {
            for (const next of s.shrink()) yield wrap(next)
          },
        })
        return wrap(arb.generate(rng))
      },
    }
  },
  assert<T>(arb: Arbitrary<T>, predicate: (value: T) => boolean | void, opts: { numRuns?: number; seed?: number } = {}): { runs: number; seed: number } {
    const numRuns = opts.numRuns ?? 150
    const seed = opts.seed ?? 0x5f3759df
    const rng = createRng(seed)
    const test = (v: T): Error | null => {
      try {
        const res = predicate(v)
        return res === false ? new Error("Property returned false") : null
      } catch (err) {
        return err instanceof Error ? err : new Error(String(err))
      }
    }
    for (let run = 0; run < numRuns; run++) {
      let current = arb.generate(rng)
      let failure = test(current.value)
      if (!failure) continue
      let shrinkSteps = 0
      let improved = true
      while (improved && shrinkSteps < 200) {
        improved = false
        for (const cand of current.shrink()) {
          shrinkSteps += 1
          const candErr = test(cand.value)
          if (candErr) {
            current = cand
            failure = candErr
            improved = true
            break
          }
          if (shrinkSteps >= 200) break
        }
      }
      throw new Error(
        `Property failed after ${run + 1} run(s) [seed=${seed}, shrinks=${shrinkSteps}]: ${failure.message}\nCounterexample: ${JSON.stringify(current.value)}`,
      )
    }
    return { runs: numRuns, seed }
  },
}
