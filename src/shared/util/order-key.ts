const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'
const BASE = DIGITS.length
const ZERO = DIGITS[0] as string
const MAX = DIGITS[BASE - 1] as string

function digitIndex(digit: string): number {
  const index = DIGITS.indexOf(digit)
  if (index < 0) throw new Error(`Invalid base-62 order-key digit: ${digit}`)
  return index
}

function integerLength(head: string): number {
  if (head >= 'a' && head <= 'z') return head.charCodeAt(0) - 'a'.charCodeAt(0) + 2
  if (head >= 'A' && head <= 'Z') return 'Z'.charCodeAt(0) - head.charCodeAt(0) + 2
  throw new Error(`Invalid order-key integer head: ${head}`)
}

function integerPart(key: string): string {
  if (!key) throw new Error('Order keys must not be empty')
  const length = integerLength(key[0] as string)
  if (key.length < length) throw new Error(`Invalid order key: ${key}`)
  const integer = key.slice(0, length)
  for (const digit of integer.slice(1)) digitIndex(digit)
  return integer
}

function incrementInteger(integer: string): string | null {
  const head = integer[0] as string
  const digits = integer.slice(1).split('')
  let carry = true
  for (let index = digits.length - 1; index >= 0 && carry; index -= 1) {
    const next = digitIndex(digits[index] as string) + 1
    if (next === BASE) {
      digits[index] = ZERO
    } else {
      digits[index] = DIGITS[next] as string
      carry = false
    }
  }
  if (!carry) return head + digits.join('')
  if (head === 'Z') return `a${ZERO}`
  if (head === 'z') return null
  if (head >= 'a' && head < 'z') {
    return String.fromCharCode(head.charCodeAt(0) + 1) + ZERO.repeat(digits.length + 1)
  }
  return String.fromCharCode(head.charCodeAt(0) + 1) + ZERO.repeat(digits.length - 1)
}

function decrementInteger(integer: string): string | null {
  const head = integer[0] as string
  const digits = integer.slice(1).split('')
  let borrow = true
  for (let index = digits.length - 1; index >= 0 && borrow; index -= 1) {
    const next = digitIndex(digits[index] as string) - 1
    if (next < 0) {
      digits[index] = MAX
    } else {
      digits[index] = DIGITS[next] as string
      borrow = false
    }
  }
  if (!borrow) return head + digits.join('')
  if (head === 'a') return `Z${MAX}`
  if (head === 'A') return null
  if (head > 'a' && head <= 'z') {
    return String.fromCharCode(head.charCodeAt(0) - 1) + MAX.repeat(digits.length - 1)
  }
  return String.fromCharCode(head.charCodeAt(0) - 1) + MAX.repeat(digits.length + 1)
}

/** Returns a fractional suffix strictly between a and b (where null is positive infinity). */
function midpoint(a: string, b: string | null): string {
  if (b !== null && a >= b) throw new Error(`Invalid midpoint bounds: ${a}, ${b}`)
  if (a.endsWith(ZERO)) throw new Error(`Invalid fractional order key: ${a}`)

  let prefix = ''
  while (b !== null && (a[0] ?? ZERO) === b[0]) {
    prefix += b[0] as string
    a = a.slice(1)
    b = b.slice(1)
  }

  const digitA = a ? digitIndex(a[0] as string) : 0
  const digitB = b ? digitIndex(b[0] as string) : BASE
  if (digitB - digitA > 1) {
    return prefix + (DIGITS[Math.floor((digitA + digitB) / 2)] as string)
  }
  if (b && b.length > 1) return prefix + b[0]
  return prefix + (DIGITS[digitA] as string) + midpoint(a.slice(1), null)
}

function isCanonical(key: string): boolean {
  try {
    const integer = integerPart(key)
    return !key.slice(integer.length).endsWith(ZERO)
  } catch {
    return false
  }
}

function assertBase62(key: string | null): void {
  if (key === null) return
  if (!key || [...key].some((digit) => !DIGITS.includes(digit))) {
    throw new Error(`Invalid base-62 order key: ${key}`)
  }
}

function genericKeyBetween(a: string | null, b: string | null): string {
  if (a === null && b === null) return `a${ZERO}`
  if (a === null) {
    const first = digitIndex((b as string)[0] as string)
    if (first === 0) {
      if ((b as string).length > 1) return ZERO
      throw new Error(`No base-62 string exists before ${b}`)
    }
    return DIGITS[Math.floor(first / 2)] as string
  }
  if (b === null) return `${a}${DIGITS[Math.floor(BASE / 2)] as string}`

  let commonLength = 0
  while (a[commonLength] === b[commonLength]) commonLength += 1
  const prefix = a.slice(0, commonLength)
  if (commonLength === a.length) {
    const nextB = digitIndex(b[commonLength] as string)
    if (nextB > 0) return prefix + (DIGITS[Math.floor(nextB / 2)] as string)
    if (b.length > commonLength + 1) return `${prefix}${ZERO}`
    throw new Error(`No base-62 string exists strictly between ${a} and ${b}`)
  }

  const nextA = digitIndex(a[commonLength] as string)
  const nextB = digitIndex(b[commonLength] as string)
  if (nextB - nextA > 1) {
    return prefix + (DIGITS[Math.floor((nextA + nextB) / 2)] as string)
  }
  return `${a}${DIGITS[Math.floor(BASE / 2)] as string}`
}

/**
 * Generates a canonical base-62 key strictly between the supplied bounds.
 * Canonical keys use a variable-length integer prefix, which keeps repeated
 * prepends/appends logarithmic instead of growing one character per insert.
 */
export function keyBetween(a: string | null, b: string | null): string {
  assertBase62(a)
  assertBase62(b)
  if (a !== null && b !== null && a >= b) {
    throw new Error(`Order-key bounds must be increasing: ${a}, ${b}`)
  }
  if ((a !== null && !isCanonical(a)) || (b !== null && !isCanonical(b))) {
    return genericKeyBetween(a, b)
  }

  if (a === null) {
    if (b === null) return `a${ZERO}`
    const integerB = integerPart(b)
    const fractionB = b.slice(integerB.length)
    if (integerB === b) return decrementInteger(integerB) ?? genericKeyBetween(null, b)
    return fractionB ? integerB + midpoint('', fractionB) : integerB
  }

  if (b === null) {
    const integerA = integerPart(a)
    const fractionA = a.slice(integerA.length)
    const nextInteger = incrementInteger(integerA)
    return nextInteger ?? integerA + midpoint(fractionA, null)
  }

  const integerA = integerPart(a)
  const integerB = integerPart(b)
  const fractionA = a.slice(integerA.length)
  const fractionB = b.slice(integerB.length)
  if (integerA === integerB) return integerA + midpoint(fractionA, fractionB)

  const nextInteger = incrementInteger(integerA)
  if (nextInteger !== null && nextInteger < b) return nextInteger
  return integerA + midpoint(fractionA, null)
}

export function keysBetween(a: string | null, b: string | null, n: number): string[] {
  if (!Number.isSafeInteger(n) || n < 0) throw new RangeError('n must be a non-negative integer')
  if (n === 0) return []
  if (n === 1) return [keyBetween(a, b)]

  const leftCount = Math.floor(n / 2)
  const middle = keyBetween(a, b)
  return [
    ...keysBetween(a, middle, leftCount),
    middle,
    ...keysBetween(middle, b, n - leftCount - 1)
  ]
}

export function initialKeys(n: number): string[] {
  return keysBetween(null, null, n)
}
