import { describe, expect, it } from 'vitest'
import { ParseExpression } from '../ExpressionParse.js'
import { ResolveExpression } from '../ExpressionResolve.js'

function run(expr: string, getVariableValue: (id: string) => any = () => undefined): any {
	return ResolveExpression(ParseExpression(expr), {
		unknownVariableValue: '$NA',
		getVariableValue,
		parseVariables: null,
	})
}

describe('delete operator', () => {
	it('removes a key so it no longer appears in objectKeys', () => {
		expect(run('let o = { a: 1, b: 2 }; delete o.a; objectKeys(o)')).toEqual(['b'])
		expect(run('let o = { a: 1, b: 2 }; delete o["b"]; o')).toEqual({ a: 1 })
		expect(run('let o = { a: 1, b: 2 }; let k = "a"; delete o[k]; o')).toEqual({ b: 2 })
	})

	it('removes a key set to undefined, unlike assigning undefined', () => {
		expect(run('let o = { a: 1 }; o.a = undefined; objectKeys(o)')).toEqual(['a'])
		expect(run('let o = { a: 1 }; delete o.a; objectKeys(o)')).toEqual([])
	})

	it('coerces computed keys to strings', () => {
		expect(run('let o = { 1: "x", 2: "y" }; delete o[1]; o')).toEqual({ 2: 'y' })
	})

	it('removes nested keys', () => {
		expect(run('let o = { a: { b: 1, c: 2 } }; delete o.a.b; o')).toEqual({ a: { c: 2 } })
	})

	it('returns true, including for missing keys', () => {
		expect(run('let o = { a: 1 }; delete o.a')).toBe(true)
		expect(run('let o = { a: 1 }; delete o.z')).toBe(true)
	})

	it('works on a const binding', () => {
		expect(run('const o = { a: 1, b: 2 }; delete o.a; o')).toEqual({ b: 2 })
	})

	it('is lenient on null and undefined objects, like member reads', () => {
		expect(run('let o = null; delete o?.a')).toBe(true)
		expect(run('let o = {}; delete o?.a?.b')).toBe(true)
		expect(run('let o = {}; delete o.a.b')).toBe(true)
	})

	it('does not modify the host variable value', () => {
		const value = { a: 1, b: 2 }
		expect(run('let o = $(my:obj); delete o.a; o', () => value)).toEqual({ b: 2 })
		expect(value).toEqual({ a: 1, b: 2 })
	})

	it('rejects deleting from arrays', () => {
		expect(() => run('let a = [1, 2, 3]; delete a[0]')).toThrow(/Deleting from an array is not allowed/)
	})

	it('rejects deleting from non-objects', () => {
		expect(() => run('let s = "abc"; delete s[0]')).toThrow(/Cannot delete property "0" of a string/)
		expect(() => run('let n = 5; delete n.a')).toThrow(/of a number/)
		expect(() => run('let f = () => 1; delete f.a')).toThrow(/of a function/)
	})

	it('rejects banned properties', () => {
		expect(() => run('let o = {}; delete o.__proto__')).toThrow(/Deletion of property "__proto__" is not allowed/)
		expect(() => run('let o = {}; delete o["constructor"]')).toThrow(/is not allowed/)
	})

	it('cannot remove inherited members', () => {
		expect(run('let o = {}; delete o.toString; o')).toEqual({})
		expect(run('let o = {}; delete o.hasOwnProperty; jsonstringify(o)')).toBe('{}')
	})

	it('handles the issue use case', () => {
		expect(
			run(`
				let ports = { a: [1], b: [2], c: [3] }
				for (const k of arraySort(objectKeys(ports))) {
					if (k === 'b') delete ports[k]
				}
				ports
			`)
		).toEqual({ a: [1], c: [3] })
	})
})
