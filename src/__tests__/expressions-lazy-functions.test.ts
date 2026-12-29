import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createExpressionFunctions } from '../ExpressionFunctions.js'
import { ParseExpression } from '../ExpressionParse.js'
import { ResolveExpression } from '../ExpressionResolve.js'

vi.mock('../ExpressionFunctions.js', { spy: true })

function evaluate(expr: string): unknown {
	return ResolveExpression(ParseExpression(expr), {
		unknownVariableValue: '$NA',
		getVariableValue: () => 5,
		parseVariables: null,
	})
}

// Building the builtins is slow compared to evaluating a small expression, and hosts evaluate a lot of those
describe('builtin function table', () => {
	beforeEach(() => {
		vi.mocked(createExpressionFunctions).mockClear()
	})

	it('is not built when no builtin is called', () => {
		expect(evaluate('f = (x) => x + 1; f($(a:b)) > 2 ? `${PI > 3}` : 0')).toBe('true')
		expect(createExpressionFunctions).not.toHaveBeenCalled()
	})

	it('is built once per evaluation', () => {
		expect(evaluate('arrayMap([1.4, 2.6], (v) => round(v) + abs(-1))')).toEqual([2, 4])
		expect(createExpressionFunctions).toHaveBeenCalledTimes(1)
	})
})
