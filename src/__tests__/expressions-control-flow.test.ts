import { describe, expect, it } from 'vitest'
import { ParseExpression } from '../ExpressionParse.js'
import { ResolveExpression } from '../ExpressionResolve.js'

const noVars = (): undefined => undefined

function run(expr: string): any {
	return ResolveExpression(ParseExpression(expr), {
		unknownVariableValue: '$NA',
		getVariableValue: noVars,
		parseVariables: null,
	})
}

function runWithOptions(
	expr: string,
	options: { maxOperations?: number; maxCallDepth?: number; stringConcatenation?: boolean }
): any {
	return ResolveExpression(ParseExpression(expr), {
		unknownVariableValue: '$NA',
		getVariableValue: noVars,
		parseVariables: null,
		...options,
	})
}

describe('control flow', () => {
	describe('if / else', () => {
		it('runs the taken branch', () => {
			expect(run('let r = 0; if (1 > 0) { r = 1 } else { r = 2 }; r')).toBe(1)
			expect(run('let r = 0; if (1 < 0) { r = 1 } else { r = 2 }; r')).toBe(2)
		})

		it('uses JS truthiness', () => {
			expect(run("let r = 'x'; if ('') { r = 'a' } else { r = 'b' }; r")).toBe('b')
			expect(run("let r = ''; if ('hi') { r = 'a' } else { r = 'b' }; r")).toBe('a')
			expect(run('let r = 0; if (0) { r = 1 }; r')).toBe(0)
		})

		it('supports else-if chains and missing else', () => {
			expect(run('let r = 0; if (false) { r = 1 } else if (true) { r = 2 } else { r = 3 }; r')).toBe(2)
			expect(run('let r = 9; if (false) { r = 1 }; r')).toBe(9)
		})

		it('a bare if statement evaluates to undefined', () => {
			expect(run('if (true) { 5 }')).toBeUndefined()
		})
	})

	describe('while', () => {
		it('loops until the condition is false', () => {
			expect(run('let i = 0; let s = 0; while (i < 5) { s = s + i; i = i + 1 }; s')).toBe(10)
		})

		it('break exits the loop', () => {
			expect(run('let i = 0; while (true) { if (i === 3) { break }; i = i + 1 }; i')).toBe(3)
		})

		it('continue skips to the next iteration', () => {
			expect(run('let i = 0; let s = 0; while (i < 5) { i = i + 1; if (i === 3) { continue }; s = s + i }; s')).toBe(
				1 + 2 + 4 + 5
			)
		})
	})

	describe('for', () => {
		it('classic counting loop with i++', () => {
			expect(run('let s = 0; for (let i = 0; i < 4; i++) { s = s + i }; s')).toBe(6)
		})

		it('break and continue', () => {
			expect(run('let s = 0; for (let i = 0; i < 10; i++) { if (i === 5) { break }; s = s + i }; s')).toBe(10)
			expect(run('let s = 0; for (let i = 0; i < 5; i++) { if (i === 2) { continue }; s = s + i }; s')).toBe(
				0 + 1 + 3 + 4
			)
		})

		it('loop variable is scoped to the loop', () => {
			expect(run('for (let i = 0; i < 3; i++) { i }; i')).toBeUndefined()
		})
	})

	describe('for...of', () => {
		it('iterates arrays', () => {
			expect(run('let s = 0; for (const x of [1, 2, 3]) { s = s + x }; s')).toBe(6)
		})

		it('iterates strings', () => {
			// Note: `+` is numeric-only in this dialect, so string building uses template literals
			expect(run("let s = ''; for (const c of 'abc') { s = `${c}${s}` }; s")).toBe('cba')
		})

		it('break and continue', () => {
			expect(run('let s = 0; for (const x of [1, 2, 3, 4]) { if (x === 3) { break }; s = s + x }; s')).toBe(3)
			expect(run('let s = 0; for (const x of [1, 2, 3, 4]) { if (x === 2) { continue }; s = s + x }; s')).toBe(
				1 + 3 + 4
			)
		})

		it('throws when the right-hand side is not iterable', () => {
			expect(() => run('for (const x of 5) { x }')).toThrow(/not iterable/)
			expect(() => run('for (const x of null) { x }')).toThrow(/null or undefined/)
		})
	})

	describe('result value', () => {
		it('is undefined when the script ends in a control-flow statement', () => {
			expect(run('for (const x of [1, 2, 3]) { x }')).toBeUndefined()
			expect(run('let x = 1; while (x < 3) { x = x + 1 }')).toBeUndefined()
		})

		it('is the trailing expression value when present', () => {
			expect(run('let s = 0; for (const x of [1, 2, 3]) { s = s + x }; s')).toBe(6)
		})
	})
})

describe('scoping', () => {
	it('bare assignment mutates an existing outer binding', () => {
		expect(run("let a = 'outer'; if (true) { a = 'inner' }; a")).toBe('inner')
	})

	it('let shadows an outer binding inside a block', () => {
		expect(run("let a = 'outer'; if (true) { let a = 'inner'; a }; a")).toBe('outer')
	})

	it('a name first touched (bare) inside a block stays block-local', () => {
		expect(run('if (true) { y = 5 }; y')).toBeUndefined()
	})

	it('accumulator declared above the loop works', () => {
		expect(run('total = 0; for (const x of [10, 20, 30]) { total = total + x }; total')).toBe(60)
	})

	it('const reassignment throws', () => {
		expect(() => run('const a = 1; a = 2')).toThrow(/constant/)
	})

	it('let redeclaration in the same scope throws', () => {
		expect(() => run('let a = 1; let a = 2')).toThrow(/already been declared/)
	})

	it('reading an undeclared identifier is undefined (not an error)', () => {
		expect(run('nope')).toBeUndefined()
	})
})

describe('arrow functions and closures', () => {
	it('expression body', () => {
		expect(run('let f = x => x + 1; f(10)')).toBe(11)
		expect(run('let add = (a, b) => a + b; add(2, 3)')).toBe(5)
	})

	it('block body with return', () => {
		expect(run('let f = x => { let y = x * 2; return y + 1 }; f(5)')).toBe(11)
	})

	it('block body without return yields undefined', () => {
		expect(run('let f = x => { x + 1 }; f(5)')).toBeUndefined()
	})

	it('captures the defining environment (by reference)', () => {
		expect(run('let x = 10; let f = () => x; x = 20; f()')).toBe(20)
		expect(run('let make = a => () => a; let g = make(7); g()')).toBe(7)
	})

	it('supports recursion', () => {
		expect(run('let fact = n => n <= 1 ? 1 : n * fact(n - 1); fact(5)')).toBe(120)
	})

	it('can be passed to a builtin that invokes it', () => {
		expect(run('arrayMap([1, 2, 3], x => x * 2)')).toEqual([2, 4, 6])
		expect(run('arrayReduce([1, 2, 3, 4], (a, b) => a + b, 0)')).toBe(10)
	})

	it('a scoped function shadows a builtin of the same name', () => {
		expect(run('let round = x => x + 100; round(1)')).toBe(101)
	})

	it('return inside a loop inside a function exits the function', () => {
		expect(
			run("let f = () => { for (const x of [1, 2, 3]) { if (x === 2) { return 'hit' } }; return 'miss' }; f()")
		).toBe('hit')
	})
})

describe('execution budget', () => {
	it('aborts an infinite loop', () => {
		expect(() => run('while (true) { 1 }')).toThrow(/maximum number of operations/)
	})

	it('aborts unbounded recursion with a call-depth error', () => {
		expect(() => run('let f = n => f(n); f(1)')).toThrow(/maximum call depth/)
	})

	it('allows a large-but-bounded loop', () => {
		expect(run('let s = 0; for (let i = 0; i < 10000; i++) { s = s + 1 }; s')).toBe(10000)
	})

	it('the abort cannot be produced as a normal value (it is thrown, not returned)', () => {
		// A script that would loop forever never yields a value
		expect(() => run('let r = 0; while (true) { r = r + 1 }; r')).toThrow(/maximum number of operations/)
	})
})

describe('per-iteration loop scoping', () => {
	it('classic for(let) gives each iteration its own binding (closures capture per-iteration value)', () => {
		expect(
			run('let fns = []; for (let i = 0; i < 3; i++) { fns = [...fns, () => i] }; arrayMap(fns, f => f())')
		).toEqual([0, 1, 2])
	})

	it('for...of gives each iteration its own binding', () => {
		expect(
			run('let fns = []; for (const x of [10, 20, 30]) { fns = [...fns, () => x] }; arrayMap(fns, f => f())')
		).toEqual([10, 20, 30])
	})

	it('a const loop variable cannot be reassigned by the update', () => {
		expect(() => run('for (const i = 0; i < 3; i++) { i }')).toThrow(/constant/)
	})
})

describe('configurable execution budget', () => {
	it('a lower operation limit aborts a loop the default would allow', () => {
		// Fine under the default budget...
		expect(run('let s = 0; for (let i = 0; i < 1000; i++) { s = s + 1 }; s')).toBe(1000)
		// ...but aborts with a tight limit
		expect(() =>
			runWithOptions('let s = 0; for (let i = 0; i < 1000; i++) { s = s + 1 }; s', { maxOperations: 100 })
		).toThrow(/maximum number of operations/)
	})

	it('a lower call-depth limit aborts recursion the default would allow', () => {
		// 50-deep recursion is fine by default
		expect(run('let f = n => n <= 0 ? 0 : f(n - 1); f(50)')).toBe(0)
		// ...but not with a shallow limit
		expect(() => runWithOptions('let f = n => n <= 0 ? 0 : f(n - 1); f(50)', { maxCallDepth: 10 })).toThrow(
			/maximum call depth/
		)
	})
})

describe('budget boundaries (stupidly low limits)', () => {
	it('maxOperations counts loop iterations exactly', () => {
		// One iteration fits in a budget of 1...
		expect(runWithOptions('let s = 0; for (let i = 0; i < 1; i++) { s = s + 1 }; s', { maxOperations: 1 })).toBe(1)
		// ...a second iteration does not
		expect(() => runWithOptions('for (let i = 0; i < 2; i++) { 1 }', { maxOperations: 1 })).toThrow(
			/maximum number of operations/
		)
	})

	it('a zero operation budget aborts the first loop iteration', () => {
		expect(() => runWithOptions('for (let i = 0; i < 1; i++) { 1 }', { maxOperations: 0 })).toThrow(
			/maximum number of operations/
		)
		// ...but a loop that never iterates costs nothing
		expect(runWithOptions('while (false) { 1 }', { maxOperations: 0 })).toBeUndefined()
		expect(runWithOptions('1 + 2', { maxOperations: 0 })).toBe(3)
	})

	it('maxOperations also counts function calls', () => {
		expect(() => runWithOptions('let f = () => 1; f()', { maxOperations: 0 })).toThrow(/maximum number of operations/)
		expect(runWithOptions('let f = () => 1; f()', { maxOperations: 1 })).toBe(1)
	})

	it('maxCallDepth limits nesting exactly', () => {
		// One level of call is allowed at depth 1...
		expect(runWithOptions('let f = () => 1; f()', { maxCallDepth: 1 })).toBe(1)
		// ...a nested call is not
		expect(() => runWithOptions('let f = () => 1; let g = () => f(); g()', { maxCallDepth: 1 })).toThrow(
			/maximum call depth/
		)
	})

	it('a zero call-depth budget aborts any call', () => {
		expect(() => runWithOptions('let f = () => 1; f()', { maxCallDepth: 0 })).toThrow(/maximum call depth/)
	})

	it('the budget is per-evaluation (a tight limit does not leak between calls)', () => {
		const expr = 'let s = 0; for (let i = 0; i < 5; i++) { s = s + 1 }; s'
		expect(runWithOptions(expr, { maxOperations: 5 })).toBe(5)
		expect(runWithOptions(expr, { maxOperations: 5 })).toBe(5)
	})
})

describe('spread elements are charged against the operation budget', () => {
	const OPS = /maximum number of operations/

	it('aborts exponential growth via array spread inside a loop', () => {
		// Each iteration doubles `a`; without charging the copies this allocates ~2^40 elements in 40 operations
		expect(() => run('let a = [1]; for (let i = 0; i < 40; i++) { a = [...a, ...a] }; 0')).toThrow(OPS)
	})

	it('aborts exponential growth via spread call arguments', () => {
		// (a lower limit, as V8's own argument-count limit would otherwise trip first)
		expect(() =>
			runWithOptions('let a = [1]; for (let i = 0; i < 40; i++) { a = arrayConcat(...a, ...a) }; 0', {
				maxOperations: 1000,
			})
		).toThrow(OPS)
	})

	it('aborts exponential growth via arrayConcat and arrayFlat', () => {
		expect(() => run('let a = [1]; for (let i = 0; i < 40; i++) { a = arrayConcat(a, a) }; 0')).toThrow(OPS)
		expect(() => run('let a = [1]; for (let i = 0; i < 40; i++) { a = arrayFlat([a, a]) }; 0')).toThrow(OPS)
	})

	it('charges 1 operation per 100 elements, accumulating across spreads', () => {
		const hundred = '[' + Array.from({ length: 100 }, (_, i) => i).join(',') + ']'
		expect(runWithOptions(`let b = [...${hundred}]; 0`, { maxOperations: 1 })).toBe(0)
		expect(() => runWithOptions(`let b = [...${hundred}]; 0`, { maxOperations: 0 })).toThrow(OPS)
		expect(() => runWithOptions(`let b = [...${hundred}, ...[1]]; 0`, { maxOperations: 0 })).toThrow(OPS)
		// Small spreads add up instead of each costing a whole operation
		expect(runWithOptions('[...[1, 2], ...[3]]', { maxOperations: 0 })).toEqual([1, 2, 3])
		expect(runWithOptions('max(...[1, 2, 3])', { maxOperations: 0 })).toBe(3)
		expect(runWithOptions('({ ...{ a: 1 }, ...{ b: 2 } })', { maxOperations: 0 })).toEqual({ a: 1, b: 2 })
	})

	it('charges object spread by key count', () => {
		const hundredKeys = '{' + Array.from({ length: 100 }, (_, i) => `k${i}: ${i}`).join(',') + '}'
		expect(runWithOptions(`let o = { ...${hundredKeys} }; 0`, { maxOperations: 1 })).toBe(0)
		expect(() => runWithOptions(`let o = { ...${hundredKeys} }; 0`, { maxOperations: 0 })).toThrow(OPS)
	})

	it('builtins charge for their own work', () => {
		const hundred = '[' + Array.from({ length: 100 }, (_, i) => i).join(',') + ']'
		const charged = (expr: string) => {
			expect(runWithOptions(`let r = ${expr}; 0`, { maxOperations: 5 })).toBe(0)
			expect(() => runWithOptions(`let r = ${expr}; 0`, { maxOperations: 0 })).toThrow(OPS)
		}
		const free = (expr: string) => expect(runWithOptions(`let r = ${expr}; 0`, { maxOperations: 0 })).toBe(0)

		// Each of these does work proportional to a 100-element (or character) input or result
		charged(`arrayIncludes(${hundred}, 5)`)
		charged(`join(${hundred})`)
		charged(`jsonstringify(${hundred})`)
		charged(`jsonparse('${hundred}')`)
		charged(`jsonpath(${hundred}, '$[0]')`)
		charged(`split('${'x,'.repeat(99)}x', ',')`)
		charged(`split('${'x'.repeat(100)}', '')`)
		charged(`jsonpath('${' '.repeat(299)}1', '$')`)
		charged(`replaceAll('${'x'.repeat(100)}', 'x', 'y')`)
		charged(`objectKeys(${hundred})`)
		charged(`arrayReverse(${hundred})`)

		// Text is charged by length, whether read or produced
		const text = `'${'x'.repeat(100)}'`
		charged(`toUpperCase(${text})`)
		charged(`includes(${text}, 'y')`)
		charged(`concat(${text})`)
		charged(`trim(${text})`)
		charged(`encode(${text}, 'hex')`)
		charged(`join(['a', 'b'], ${text})`)
		charged(`replaceAll('${'x'.repeat(10)}', 'x', '${'y'.repeat(9)}')`)
		charged(`jsonstringify([${text}])`)
		charged(`${text} === 'y'`)
		charged(`\`\${${text}}\``)

		// ...while these only look at their argument, or do work independent of its size
		free(`length(${hundred})`)
		free(`round(1.5)`)
		free(`'${'x'.repeat(98)}'`)
	})

	it('sort costs n log n', () => {
		// 16 elements * log2(16) = 64 fits in one operation; 32 * 5 = 160 does not
		const list = (n: number) => '[' + Array.from({ length: n }, (_, i) => n - i).join(',') + ']'
		expect(runWithOptions(`let r = arraySort(${list(16)}); 0`, { maxOperations: 0 })).toBe(0)
		expect(() => runWithOptions(`let r = arraySort(${list(32)}); 0`, { maxOperations: 0 })).toThrow(OPS)
	})

	it.each([
		['concat()', 's = concat(s, s)'],
		['a template literal', 's = `${s}${s}`'],
	])('doubling a string with %s in a loop exhausts the budget', (_, step) => {
		const start = Date.now()
		expect(() => run(`let s = 'a'; for (let i = 0; i < 40; i++) { ${step} }; strlen(s)`)).toThrow(OPS)
		expect(Date.now() - start).toBeLessThan(1000)
	})

	it('doubling a string with + (stringConcatenation) in a loop exhausts the budget', () => {
		expect(() =>
			runWithOptions(`let s = 'a'; for (let i = 0; i < 40; i++) { s = s + s }; strlen(s)`, {
				stringConcatenation: true,
			})
		).toThrow(OPS)
	})

	it('repeatedly processing a large string is charged', () => {
		const large = (expr: string) =>
			`let s = 'a'; for (let i = 0; i < 20; i++) { s = concat(s, s) }; for (let i = 0; i < 10000; i++) { ${expr} }; 0`
		for (const expr of [
			'toUpperCase(s)',
			"replaceAll(s, 'a', 'b')",
			"includes(s, 'b')",
			"s === 'b'",
			'strlen(`${s}`)',
		]) {
			expect(() => run(large(expr))).toThrow(OPS)
		}
	})

	it('replaceAll charges for the text its $ substitutions copy in, before replacing', () => {
		// Each match inserts the text before it, so 20,000 matches would build ~200M characters
		const start = Date.now()
		expect(() => run(`let s = '${'a'.repeat(20000)}'; let r = replaceAll(s, 'a', '$\`'); 0`)).toThrow(OPS)
		expect(Date.now() - start).toBeLessThan(1000)

		// The substitutions themselves still work
		expect(run("replaceAll('aXb', 'X', '[$$]')")).toBe('a[$]b')
		expect(run("replaceAll('aXb', 'X', '[$&]')")).toBe('a[X]b')
		expect(run("replaceAll('aXb', 'X', '[$`]')")).toBe('a[a]b')
		expect(run("replaceAll('aXb', 'X', \"[$']\")")).toBe('a[b]b')
		expect(run("replaceAll('aXb', 'X', '[$1]')")).toBe('a[$1]b')
	})

	it('copying an object charges for its property names', () => {
		const start = Date.now()
		expect(() =>
			run(
				`let k = 'a'; for (let i = 0; i < 20; i++) { k = concat(k, k) }; let o = {}; o[k] = 0; for (let i = 0; i < 300; i++) { jsonstringify(o) }; 0`
			)
		).toThrow(OPS)
		expect(Date.now() - start).toBeLessThan(1000)
		expect(() => runWithOptions(`let r = jsonstringify({ ${'k'.repeat(200)}: 0 }); 0`, { maxOperations: 1 })).toThrow(
			OPS
		)
	})

	it('arrayFlat charges for every outer slot, even when they hold empty arrays', () => {
		const start = Date.now()
		expect(() =>
			run(
				`let a = [[]]; for (let i = 0; i < 17; i++) { a = [...a, ...a] }; for (let i = 0; i < 9000; i++) { arrayFlat(a) }; 0`
			)
		).toThrow(OPS)
		expect(Date.now() - start).toBeLessThan(1000)
	})

	it('jsonpath does not mistake running out of budget for a malformed path', () => {
		expect(() => runWithOptions(`jsonpath({}, '${'a'.repeat(100)}'); 0`, { maxOperations: 0 })).toThrow(OPS)
	})

	it('iterating or spreading a string is charged before the characters are copied', () => {
		expect(() => runWithOptions(`for (const c of '${'x'.repeat(200)}') { break }; 0`, { maxOperations: 1 })).toThrow(
			OPS
		)
		expect(() => runWithOptions(`[...'${'x'.repeat(200)}']; 0`, { maxOperations: 1 })).toThrow(OPS)
		expect(() => runWithOptions(`({...'${'x'.repeat(200)}'}); 0`, { maxOperations: 1 })).toThrow(OPS)
	})

	it('still allows building a moderately sized string by appending in a loop', () => {
		expect(run("let s = ''; for (let i = 0; i < 1000; i++) { s = concat(s, 'x') }; strlen(s)")).toBe(1000)
	})

	it('still allows building a moderately sized array by appending in a loop', () => {
		expect(run('let out = []; for (let i = 0; i < 1000; i++) { out = [...out, i] }; length(out)')).toBe(1000)
	})
})

describe('shared nested structures', () => {
	const OPS = /maximum number of operations/
	// `a` holds the previous `a` twice: cheap to build, but 2^40 nodes to walk
	const DAG = 'let a = [1]; for (let i = 0; i < 40; i++) { a = [a, a] };'

	it('building one is fine', () => {
		expect(run(`${DAG} 0`)).toBe(0)
	})

	it.each([
		['jsonstringify', 'jsonstringify(a)'],
		['jsonpath', "jsonpath(a, '$..*')"],
		['join', 'join(a)'],
		['template literal', '`${a}`'],
		['arithmetic', 'a + 1'],
		['comparison', "a == 'x'"],
		['member key', 'let o = {}; o[a]'],
		['computed object key', '({ [a]: 1 })'],
		['update', 'let b = a; b++'],
		['string builtin', 'trim(a)'],
		['number builtin', 'round(a)'],
		['colour channel', 'rgb(a, 0, 0)'],
		['returning it', 'a'],
	])('walking it via %s runs out of budget', (_name, expr) => {
		expect(() => run(`${DAG} ${expr}`)).toThrow(OPS)
	})

	it('identity comparison does not walk it', () => {
		expect(run(`${DAG} a === a`)).toBe(true)
	})
})

describe('deeply nested values do not overflow the native stack', () => {
	it('walking a deep single-child chain completes instead of throwing a RangeError', () => {
		// 20000-deep nesting is only ~20200 operations (under the default budget), but a recursive walk of
		// the result would throw "Maximum call stack size exceeded" first. The iterative walk completes.
		const result = run('let a = 0; for (let i = 0; i < 20000; i++) { a = [a] }; a')
		expect(Array.isArray(result)).toBe(true)
	})
})

describe('circular references', () => {
	it('blocks assigning an object into itself', () => {
		expect(() => run('let o = {}; o.self = o')).toThrow(/circular reference/)
		expect(() => run('let a = []; a[0] = a')).toThrow(/circular reference/)
	})

	it('blocks indirect cycles', () => {
		expect(() => run('let a = {}; let b = { a }; a.b = b')).toThrow(/circular reference/)
	})

	it('allows sharing without a cycle', () => {
		expect(run('let c = { x: 1 }; let o = {}; o.a = c; o.b = c; o')).toEqual({ a: { x: 1 }, b: { x: 1 } })
	})
})

describe('fetching a large variable repeatedly is charged', () => {
	const OPS = /maximum number of operations/
	const big = Array.from({ length: 5000 }, (_, i) => i)
	const withBig = (expr: string, maxOperations?: number): any =>
		ResolveExpression(ParseExpression(expr), {
			unknownVariableValue: '$NA',
			getVariableValue: () => big,
			parseVariables: null,
			...(maxOperations === undefined ? {} : { maxOperations }),
		})

	it('getVariable() cloning a large value in a loop runs out of budget', () => {
		expect(() => withBig('let a = 0; for (let i = 0; i < 50000; i++) { a = getVariable("my", "big") }; 0')).toThrow(OPS)
	})

	it('$() cloning a large value in a loop runs out of budget', () => {
		expect(() => withBig('let a = 0; for (let i = 0; i < 50000; i++) { a = $(my:big) }; 0')).toThrow(OPS)
	})

	it('a single fetch of a moderate value is fine', () => {
		expect(withBig('length($(my:big))')).toBe(5000)
	})
})
