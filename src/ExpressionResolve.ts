import type { JsonValue } from 'type-fest'
import { chargeCoercion, chargeCopy, chargeText, chargeWalk, type ExpressionContext } from './Budget.js'
import {
	buildBlinkFunction,
	buildOscillateFunction,
	createExpressionFunctions,
	type BuiltinFunction,
	type OscillateClock,
} from './ExpressionFunctions.js'
import type { SomeExpressionNode } from './ExpressionParse.js'

/** Properties that must never be accessed or written via MemberExpression to prevent prototype pollution */
export const BANNED_PROPS = new Set([
	'__proto__',
	'constructor',
	'prototype',
	'__defineGetter__',
	'__defineSetter__',
	'__lookupGetter__',
	'__lookupSetter__',
])

// Execution budget. These are deliberately generous but finite, so a worst-case script (infinite loop,
// runaway recursion) fails fast instead of stalling the process. Reset per top-level evaluation.
// Configurable per call site via ResolveExpressionOptions - e.g. cheap/hot paths like option visibility
// checks can pass a much lower limit.
export const DEFAULT_MAX_OPERATIONS = 50_000
export const DEFAULT_MAX_CALL_DEPTH = 250
// Every N elements copied by a spread, walked when a builtin/coercion traverses a value, or characters of
// text read or copied, count as one operation. Stops doubling loops allocating unbounded memory, and
// `a = [a, a]` loops costing 2^n to walk. 100 is a rough pick: about the CPU cost of a loop iteration, and
// allows ~3k element arrays (or characters) to be built by appending in a loop at the default budget.
const ELEMENTS_PER_OPERATION = 100

export interface ResolveExpressionOptions {
	/** The value to substitute when a variable is undefined */
	unknownVariableValue: JsonValue | undefined

	/** Function to retrieve the value of a companion variable */
	getVariableValue: (variableIdOrLabel: string, nameOrUndefined?: string) => JsonValue | undefined

	/**
	 * Function to parse and interpolate variables in a string
	 * eg: `$(ab:cd) = $(ab:cd)` => `1 = 1`
	 * `undefinedValue` is the optional second argument from the expression, to substitute for unknown variables
	 */
	parseVariables: ((input: string, undefinedValue?: string) => string) | null

	/**
	 * Implements `blink()`: return whether the blink is currently in its "on" state. Both arguments are
	 * validated before they get here - `intervalMs` is a number no smaller than `MIN_CLOCK_PERIOD_MS`,
	 * and `dutyCycle` is a number in 0-1 (defaulting to `BLINK_DEFAULT_DUTY_CYCLE`) - so a host never
	 * sees whatever the expression happened to pass.
	 *
	 * Omit to leave `blink()` unsupported.
	 */
	blink?: (intervalMs: number, dutyCycle: number) => boolean

	/**
	 * Provides the clock for `oscillate()`: where the host currently is within the cycle, and how finely
	 * it can tell. The `phase` argument and the waveform shaping are applied on top of it, so a host does
	 * not implement the waveforms itself.
	 *
	 * Omit to leave `oscillate()` unsupported.
	 */
	oscillate?: OscillateClock

	/**
	 * Maximum number of loop iterations + function calls before aborting (default DEFAULT_MAX_OPERATIONS).
	 * Every 100 elements copied by a spread, or walked when a builtin or coercion reads a nested value, also count as one operation.
	 */
	maxOperations?: number
	/** Maximum closure call-stack depth before aborting (default DEFAULT_MAX_CALL_DEPTH) */
	maxCallDepth?: number

	/**
	 * Controls how the `+` operator treats its operands.
	 *  - `false` (default): always coerce both operands to numbers (the Companion behaviour,
	 *    so `'a' + 1` is `NaN`).
	 *  - `true`: prefer numeric addition, but fall back to string concatenation when the numeric result
	 *    would be `NaN` (so `'a' + 1` is `'a1'`, while `'1' + '2'` still resolves to `3`).
	 */
	stringConcatenation?: boolean

	/**
	 * Controls how escape sequences in template literal string parts are handled.
	 *  - `false` (default): the raw source text is used verbatim, so `` `a\nb` `` keeps the literal
	 *    backslash-n (the original Companion behaviour). Safe for strings such as Windows paths.
	 *  - `true`: escape sequences are processed (the "cooked" value), so `` `a\nb` `` contains a real
	 *    newline, matching standard JavaScript template literals.
	 */
	processTemplateEscapes?: boolean

	/**
	 * The effective timezone for date/time functions when no explicit `tz` argument is given.
	 * Either an IANA timezone name (undefined/empty uses the process-local timezone), or a getter that
	 * returns it. A getter is called each time a date function falls back to the default, which lets
	 * Companion register a dependency on the active timezone so expressions re-evaluate when it changes.
	 */
	defaultTimezone?: string | (() => string | undefined)
}

/** Thrown when the execution budget is exceeded. Not catchable by user code (the dialect has no try/catch). */
class ExpressionBudgetError extends Error {}

// Control-flow signals, implemented as thrown sentinels caught at the appropriate boundary.
class ReturnSignal {
	constructor(public readonly value: any) {}
}
class BreakSignal {}
class ContinueSignal {}

interface Binding {
	value: any
	isConst: boolean
}

/**
 * A lexical scope with a parent pointer. Lookups walk the chain.
 *  - `let`/`const` declare in the current scope (may shadow a parent).
 *  - a bare assignment writes to the nearest existing binding, or implicitly declares in the current scope.
 */
class Environment {
	private readonly bindings = new Map<string, Binding>()

	constructor(private readonly parent: Environment | null = null) {}

	private owner(name: string): Environment | null {
		let env: Environment | null = this
		while (env) {
			if (env.bindings.has(name)) return env
			env = env.parent
		}
		return null
	}

	has(name: string): boolean {
		return this.owner(name) !== null
	}

	get(name: string): any {
		return this.owner(name)?.bindings.get(name)?.value
	}

	declare(name: string, value: any, isConst: boolean): void {
		if (this.bindings.has(name)) throw new Error(`Identifier "${name}" has already been declared`)
		this.bindings.set(name, { value, isConst })
	}

	assign(name: string, value: any): void {
		const owner = this.owner(name)
		if (owner) {
			const binding = owner.bindings.get(name)!
			if (binding.isConst) throw new Error(`Assignment to constant "${name}"`)
			binding.value = value
		} else {
			// Implicit declaration in the current scope
			this.bindings.set(name, { value, isConst: false })
		}
	}
}

function generateUnsupportedFallback(name: string): BuiltinFunction {
	return () => {
		throw new Error(`${name} is not supported here`)
	}
}

export function ResolveExpression(node: SomeExpressionNode, options: ResolveExpressionOptions): JsonValue | undefined {
	if (!node) throw new Error('Invalid expression')

	const maxOperations = options.maxOperations ?? DEFAULT_MAX_OPERATIONS
	const maxCallDepth = options.maxCallDepth ?? DEFAULT_MAX_CALL_DEPTH

	// Captured so the narrowing survives into the wrapper closures below
	const blinkOption = options.blink
	const oscillateOption = options.oscillate

	// Per-evaluation execution budget
	let operations = 0
	let callDepth = 0
	// Copied elements not yet charged as a whole operation, so small spreads add up rather than each
	// rounding up to a full operation
	let pendingCopiedElements = 0
	const checkOperations = () => {
		if (operations > maxOperations)
			throw new ExpressionBudgetError('Expression evaluation exceeded the maximum number of operations')
	}
	const tickOperation = () => {
		operations++
		checkOperations()
	}
	// Charge `count` elements. Called before the work is done, so over-budget work never starts.
	const chargeElements = (count: number) => {
		pendingCopiedElements += count
		operations += Math.floor(pendingCopiedElements / ELEMENTS_PER_OPERATION)
		pendingCopiedElements %= ELEMENTS_PER_OPERATION
		checkOperations()
	}

	const ctx: ExpressionContext = { charge: chargeElements }

	const parseVariablesOption = options.parseVariables

	// Null-prototype map so that only the provided builtins are callable - a call like `constructor()`
	// or `toString()` must not resolve to an inherited Object.prototype method.
	const functions: Record<string, BuiltinFunction> = Object.assign(
		Object.create(null),
		createExpressionFunctions(options.defaultTimezone),
		{
			// Cloned like `$(...)`, so an expression can't mutate the host's stored value. Charge for walking
			// it first, so repeatedly fetching a large host value in a loop can't clone unbounded data free.
			getVariable: (ctx: ExpressionContext, variableIdOrLabel: string, name?: string) => {
				return cloneVariable(options.getVariableValue(variableIdOrLabel, name))
			},
			parseVariables: parseVariablesOption
				? (ctx: ExpressionContext, input: string, undefinedValue?: string) => {
						chargeCoercion(ctx, input)
						return parseVariablesOption(input, undefinedValue)
					}
				: generateUnsupportedFallback('parseVariables'),
			blink: blinkOption ? buildBlinkFunction(blinkOption) : generateUnsupportedFallback('blink'),
			oscillate: oscillateOption ? buildOscillateFunction(oscillateOption) : generateUnsupportedFallback('oscillate'),
		} satisfies Record<string, BuiltinFunction>
	)

	// Host values are cloned so an expression can't mutate them. Charge for the copy first, so fetching a
	// large value in a loop isn't free. Primitives are immutable, so are returned as-is.
	const cloneVariable = (value: any): any => {
		if (value === null || typeof value !== 'object') return value
		chargeCopy(ctx, value)
		return structuredClone(value)
	}

	// Expand a spread or for...of value into its items, charging each item against the budget before
	// they are copied (a string is split into characters)
	const spreadMetered = (value: any): any[] => {
		if (typeof value === 'string') {
			chargeText(ctx, value)
			return Array.from(value)
		}
		const items = spreadIterable(value)
		chargeElements(items.length)
		return items
	}

	const rootEnv = new Environment(null)
	rootEnv.declare('PI', Math.PI, false)

	// Resolve the property name of a MemberExpression, honouring `computed`.
	// For non-computed access (`a.b`) the property is an Identifier name, not a value to evaluate.
	const resolveMemberProperty = (node: any, env: Environment): any => {
		if (!node.computed && node.property.type === 'Identifier') return node.property.name
		const property = evalNode(node.property, env)
		chargeCoercion(ctx, property)
		// Coerce to a string key once here, so the banned-property guard, the enumerability check and the
		// actual access all see the same key. A key (object or closure) whose `toString` returns a different
		// value on each call could otherwise pass the guards as `'x'` but read/write `constructor` or a gap index.
		return String(property)
	}

	// Build a closure (arrow function) value: a real JS function so it can also be passed to builtins.
	const makeClosure = (fnNode: any, defEnv: Environment): ((...args: any[]) => any) => {
		const params: any[] = fnNode.params
		const body = fnNode.body
		const isExpressionBody: boolean = fnNode.expression

		return (...args: any[]): any => {
			tickOperation()
			if (callDepth >= maxCallDepth)
				throw new ExpressionBudgetError('Expression evaluation exceeded the maximum call depth')
			callDepth++
			try {
				const fnEnv = new Environment(defEnv)
				for (let i = 0; i < params.length; i++) fnEnv.declare(params[i].name, args[i], false)

				if (isExpressionBody) return evalNode(body, fnEnv)

				try {
					evalNode(body, fnEnv)
				} catch (e) {
					if (e instanceof ReturnSignal) return e.value
					throw e
				}
				return undefined
			} finally {
				callDepth--
			}
		}
	}

	// Run a loop body once, returning 'break' if the loop should stop. `continue` falls through normally.
	const runLoopBody = (body: any, env: Environment): 'break' | undefined => {
		tickOperation()
		try {
			evalNode(body, env)
		} catch (e) {
			if (e instanceof BreakSignal) return 'break'
			if (e instanceof ContinueSignal) return undefined
			throw e
		}
		return undefined
	}

	const bindForOfTarget = (left: any, value: any, env: Environment): void => {
		if (left.type === 'VariableDeclaration') {
			const declarator = left.declarations[0]
			env.declare(declarator.id.name, value, left.kind === 'const')
		} else if (left.type === 'Identifier') {
			env.assign(left.name, value)
		} else {
			throw new Error(`Unsupported for...of target "${left.type}"`)
		}
	}

	const evalNode = (rawNode: any, env: Environment): any => {
		const node = rawNode
		switch (node.type) {
			case 'Program': {
				try {
					let result
					for (const statement of node.body) result = evalNode(statement, env)
					return result
				} catch (e) {
					if (e instanceof ReturnSignal) return e.value
					if (e instanceof BreakSignal || e instanceof ContinueSignal)
						throw new Error('Illegal break/continue statement')
					throw e
				}
			}

			case 'BlockStatement': {
				const blockEnv = new Environment(env)
				for (const statement of node.body) evalNode(statement, blockEnv)
				return undefined
			}

			case 'ExpressionStatement':
				return evalNode(node.expression, env)

			case 'EmptyStatement':
				return undefined

			case 'IfStatement': {
				if (evalNode(node.test, env)) {
					evalNode(node.consequent, env)
				} else if (node.alternate) {
					evalNode(node.alternate, env)
				}
				return undefined
			}

			case 'WhileStatement': {
				while (evalNode(node.test, env)) {
					if (runLoopBody(node.body, env) === 'break') break
				}
				return undefined
			}

			case 'ForStatement': {
				const forEnv = new Environment(env)
				if (node.init) evalNode(node.init, forEnv)

				// Per-iteration scoping for `let`/`const` loop variables, so closures created in the body
				// capture that iteration's value (matching JS `let` semantics). Each iteration runs in a
				// fresh environment seeded with copies of the loop bindings.
				const isLetDeclaration = node.init?.type === 'VariableDeclaration' && node.init.kind !== 'var'
				const perIterationNames: string[] = isLetDeclaration
					? node.init.declarations.map((declarator: any) => declarator.id.name)
					: []
				const isConst = node.init?.type === 'VariableDeclaration' && node.init.kind === 'const'

				const nextIterationEnv = (previous: Environment): Environment => {
					if (perIterationNames.length === 0) return previous
					const fresh = new Environment(env)
					for (const name of perIterationNames) fresh.declare(name, previous.get(name), isConst)
					return fresh
				}

				let runningEnv = nextIterationEnv(forEnv)
				while (node.test ? evalNode(node.test, runningEnv) : true) {
					if (runLoopBody(node.body, runningEnv) === 'break') break
					runningEnv = nextIterationEnv(runningEnv)
					if (node.update) evalNode(node.update, runningEnv)
				}
				return undefined
			}

			case 'ForOfStatement': {
				const iterable = spreadMetered(evalNode(node.right, env))
				for (const item of iterable) {
					const iterEnv = new Environment(env)
					bindForOfTarget(node.left, item, iterEnv)
					if (runLoopBody(node.body, iterEnv) === 'break') break
				}
				return undefined
			}

			case 'ReturnStatement':
				// These sentinels are control-flow signals, not errors (kept lightweight, no stack capture)
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw new ReturnSignal(node.argument ? evalNode(node.argument, env) : undefined)

			case 'BreakStatement':
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw new BreakSignal()

			case 'ContinueStatement':
				// eslint-disable-next-line @typescript-eslint/only-throw-error
				throw new ContinueSignal()

			case 'ArrowFunctionExpression':
				return makeClosure(node, env)

			case 'Literal':
				return node.value

			case 'Identifier':
				return env.get(node.name)

			case 'UnaryExpression': {
				if (!node.prefix) throw new Error('Unexpected Unary non-prefix')

				if (node.operator === 'delete') {
					// Operates on the property reference, not its value, so the argument is not evaluated as a read
					const target = node.argument.type === 'ChainExpression' ? node.argument.expression : node.argument
					if (target.type !== 'MemberExpression') throw new Error('Only object properties can be deleted')

					const object = evalNode(target.object, env)
					const property = resolveMemberProperty(target, env)
					// Lenient like member reads: `delete a.b.c` with a missing `a.b` (or an optional chain that
					// short-circuited) has nothing to delete, which JS reports as `true`
					if (object == null) return true
					assertDeletableMember(object, property)

					// Only own, enumerable (data) properties are visible to the dialect, so only those can be removed
					if (Object.prototype.propertyIsEnumerable.call(object, property)) delete object[property]
					return true
				}

				const arg = evalNode(node.argument, env)
				if (node.operator !== '!') chargeCoercion(ctx, arg)

				switch (node.operator) {
					case '-':
						return -arg
					case '+':
						return +arg
					case '!':
						return !arg
					case '~':
						return ~arg
					default:
						throw new Error(`Unsupported unary operator "${node.operator}"`)
				}
			}

			case 'BinaryExpression': {
				const left = evalNode(node.left, env)
				const right = evalNode(node.right, env)
				if (node.operator === 'in') {
					// Only the key is coerced; the object is looked into, not converted
					chargeCoercion(ctx, left)
					return hasVisibleMember(right, String(left))
				}
				if (node.operator !== '===' && node.operator !== '!==') {
					chargeCoercion(ctx, left)
					chargeCoercion(ctx, right)
				} else {
					// Strict equality of two strings compares their characters
					chargeText(ctx, left)
					chargeText(ctx, right)
				}
				switch (node.operator) {
					case '+':
						return applyAddition(left, right, options.stringConcatenation)
					case '-':
						return Number(left) - Number(right)
					case '*':
						return Number(left) * Number(right)
					case '/':
						return Number(left) / Number(right)
					case '%':
						return Number(left) % Number(right)
					case '^':
						return Number(left) ^ Number(right)
					case '**':
						return Number(left) ** Number(right)
					case '>>':
						return Number(left) >> Number(right)
					case '<<':
						return Number(left) << Number(right)
					case '>=':
						return Number(left) >= Number(right)
					case '<=':
						return Number(left) <= Number(right)
					case '>':
						return Number(left) > Number(right)
					case '<':
						return Number(left) < Number(right)
					case '==':
						return left == right
					case '!=':
						return left != right
					case '===':
						return left === right
					case '!==':
						return left !== right
					case '&':
						return Number(left) & Number(right)
					case '|':
						return Number(left) | Number(right)

					default:
						throw new Error(`Unsupported binary operator "${node.operator}"`)
				}
			}

			case 'LogicalExpression': {
				// Note: both sides are evaluated eagerly, matching the previous jsep-based behaviour
				// (these operators used to be plain BinaryExpressions resolved the same way).
				const left = evalNode(node.left, env)
				const right = evalNode(node.right, env)
				switch (node.operator) {
					case '||':
						return left || right
					case '&&':
						return left && right
					case '??':
						return left ?? right
					default:
						throw new Error(`Unsupported logical operator "${node.operator}"`)
				}
			}

			case 'CallExpression': {
				const name: string = node.callee.name

				const args: any[] = []
				for (const arg of node.arguments) {
					if (arg.type === 'SpreadElement') {
						for (const item of spreadMetered(evalNode(arg.argument, env))) args.push(item)
					} else {
						args.push(evalNode(arg, env))
					}
				}

				// A user-defined function (arrow) bound in scope takes precedence over a builtin
				const scoped = env.has(name) ? env.get(name) : undefined
				const fn = typeof scoped === 'function' ? scoped : functions[name]
				if (typeof fn !== 'function') throw new Error(`Unsupported function "${name}"`)
				// Builtins take the context first and charge for their own work; closures meter themselves
				return fn === scoped ? fn(...args) : fn(ctx, ...args)
			}

			case 'ConditionalExpression':
				return evalNode(node.test, env) ? evalNode(node.consequent, env) : evalNode(node.alternate, env)

			case 'CompanionVariable': {
				if (node.name === undefined) throw new Error('Missing variable identifier')
				return cloneVariable(options.getVariableValue(node.name))
			}

			case 'TemplateLiteral': {
				let result = ''

				let expressionIndex = 0
				for (let i = 0; i < node.quasis.length; i++) {
					const quasi = node.quasis[i]
					if (quasi.type !== 'TemplateElement') throw new Error(`Unsupported type for template element "${quasi.type}"`)

					// By default use the raw source text. When escape processing is enabled, prefer the
					// cooked value (escape sequences interpreted), falling back to raw when cooked is null.
					result += options.processTemplateEscapes ? (quasi.value.cooked ?? quasi.value.raw) : quasi.value.raw

					if (!quasi.tail) {
						if (expressionIndex >= node.expressions.length)
							throw new Error(`Missing expression at index ${expressionIndex} in template literal`)

						const expression = node.expressions[expressionIndex]
						if (expression) {
							let value = evalNode(expression, env)
							if (value === undefined) value = options.unknownVariableValue
							chargeCoercion(ctx, value)
							result += String(value)
						}
						expressionIndex++
					}
				}

				return result
			}

			case 'SequenceExpression': {
				let result
				for (const expression of node.expressions) {
					result = evalNode(expression, env)
				}
				return result
			}

			case 'ArrayExpression': {
				const vals = []
				for (const elm of node.elements) {
					if (!elm) continue // holes (`[1, , 3]`)
					if (elm.type === 'SpreadElement') {
						for (const item of spreadMetered(evalNode(elm.argument, env))) vals.push(item)
					} else {
						vals.push(evalNode(elm, env))
					}
				}
				return vals
			}

			case 'ChainExpression':
				// Wrapper acorn places around an optional chain (`a?.b`); the inner expression does the work
				return evalNode(node.expression, env)

			case 'MemberExpression': {
				const object = evalNode(node.object, env)
				const property = resolveMemberProperty(node, env)

				// propagate null - `a?.b` short-circuits to undefined, `a.b` keeps the existing lenient null
				if (object == null) return node.optional ? undefined : object
				if (BANNED_PROPS.has(String(property))) throw new Error(`Access to property "${property}" is not allowed`)

				// Only expose own, enumerable (data) properties: object keys and array indices.
				// Built-in/inherited members such as `length` or array/string methods are not accessible.
				if (!Object.prototype.propertyIsEnumerable.call(object, property as PropertyKey)) return undefined

				return object[property]
			}

			case 'ObjectExpression': {
				const obj: Record<any, any> = {}
				for (const prop of node.properties) {
					if (prop.type === 'SpreadElement') {
						// Object spread (`{ ...a }`): copy own enumerable properties, like the data-only member model.
						// Uses direct assignment of own keys (not Object.assign) so it cannot trigger prototype pollution.
						const source = evalNode(prop.argument, env)
						if (source != null) {
							chargeText(ctx, source)
							const sourceKeys = Object.keys(source)
							chargeElements(sourceKeys.length)
							for (const sourceKey of sourceKeys) {
								if (!BANNED_PROPS.has(sourceKey)) obj[sourceKey] = source[sourceKey]
							}
						}
						continue
					}

					if (prop.type !== 'Property') throw new Error(`Invalid property type in object: ${prop.type}`)

					// Non-computed identifier keys (`{ a: 1 }`, `{ a }`) are literal property names, not variable lookups
					let key
					if (prop.computed) {
						const rawKey = evalNode(prop.key, env)
						chargeCoercion(ctx, rawKey)
						key = String(rawKey) // once, so the guard below and the write see the same key
					} else if (prop.key.type === 'Identifier') {
						key = prop.key.name
					} else {
						key = evalNode(prop.key, env)
					}

					// Block `__proto__`/`constructor`/etc. as keys so an object literal can't reach or
					// reassign a prototype (e.g. `{ __proto__: x }` or `{ ['__proto__']: x }`).
					if (BANNED_PROPS.has(String(key))) throw new Error(`Assignment to property "${key}" is not allowed`)

					const value = prop.value && evalNode(prop.value, env)

					obj[key] = value
				}
				return obj
			}

			case 'VariableDeclaration': {
				const isConst = node.kind === 'const'
				let result
				for (const declarator of node.declarations) {
					if (declarator.id.type !== 'Identifier')
						throw new Error(`Unsupported variable declaration target "${declarator.id.type}"`)

					const value = declarator.init ? evalNode(declarator.init, env) : undefined
					env.declare(declarator.id.name, value, isConst)
					result = value
				}
				return result
			}

			case 'AssignmentExpression': {
				const rightValue = evalNode(node.right, env)
				const coerces = !['=', '||=', '&&=', '??='].includes(node.operator)
				if (coerces) chargeCoercion(ctx, rightValue)

				const left = node.left
				if (left.type === 'Identifier') {
					if (coerces) chargeCoercion(ctx, env.get(left.name))
					const newValue = mutateValueForAssignment(node.operator, env.get(left.name), rightValue)
					env.assign(left.name, newValue)
					return newValue
				} else if (left.type === 'MemberExpression') {
					const object = evalNode(left.object, env)
					const property = resolveMemberProperty(left, env)
					assertAssignableMember(object, property, 'Assignment to property')

					if (coerces) chargeCoercion(ctx, object[property])
					const newValue = mutateValueForAssignment(node.operator, object[property], rightValue)
					if (chargeWalk(ctx, newValue, object)) throw new Error('Assignment would create a circular reference')

					object[property] = newValue
					return newValue
				} else {
					throw new Error(`Cannot assign to an ${left.type}`)
				}
			}

			case 'UpdateExpression': {
				const arg = node.argument
				if (arg.type === 'Identifier') {
					const delta = node.operator === '++' ? 1 : -1
					chargeCoercion(ctx, env.get(arg.name))
					const oldValue = Number(env.get(arg.name))
					const newValue = oldValue + delta
					env.assign(arg.name, newValue)
					return node.prefix ? newValue : oldValue
				} else if (arg.type === 'MemberExpression') {
					const object = evalNode(arg.object, env)
					const property = resolveMemberProperty(arg, env)
					assertAssignableMember(object, property, 'Update of property')
					chargeCoercion(ctx, object[property])

					switch (node.operator) {
						case '++':
							return node.prefix ? ++object[property] : object[property]++
						case '--':
							return node.prefix ? --object[property] : object[property]--
						default:
							throw new Error(`Unsupported update operator "${node.operator}"`)
					}
				} else {
					throw new Error(`Cannot update ${arg.type}`)
				}
			}

			default:
				throw new Error(`Unknown node "${node.type}"`)
		}
	}

	const result = evalNode(node, rootEnv)
	chargeCopy(ctx, result) // the host will likely serialise it
	return result
}

/**
 * Whether `key` is a canonical array index (a non-negative integer below 2^32 - 1 whose string form
 * round-trips). Arrays only allow assignment to indices, never to `length`, methods or other named props.
 */
function isArrayIndex(key: any): boolean {
	const num = typeof key === 'number' ? key : Number(key)
	return Number.isInteger(num) && num >= 0 && num < 4294967295 && String(num) === String(key)
}

/**
 * Guard a member write (`obj.x = ...`, `++obj.x`): reject prototype-related keys, and restrict arrays
 * to integer-index assignment (overwrite or append) so writes match the (own-enumerable, index-only) read model.
 * `action` is e.g. "Assignment to property" / "Update of property".
 */
function assertAssignableMember(object: any, property: any, action: string): void {
	if (BANNED_PROPS.has(String(property))) throw new Error(`${action} "${property}" is not allowed`)
	if (Array.isArray(object)) {
		if (!isArrayIndex(property)) throw new Error(`${action} "${property}" on an array is not allowed`)
		// No gaps: `a[4294967294] = 1` would make a 4-billion-long sparse array in one operation
		if (Number(property) > object.length)
			throw new Error(`${action} "${property}" beyond the end of the array is not allowed`)
	}
}

/**
 * Implement `key in object`: whether `object` has `key` as a property the dialect can read - an own,
 * enumerable key of an object or a valid array index. Unlike JS, inherited/built-in members such as
 * `length` or `toString` do not count (member reads cannot see them either), and a non-object is `false`
 * rather than an error.
 */
function hasVisibleMember(object: any, key: string): boolean {
	if (object === null || typeof object !== 'object') return false
	if (BANNED_PROPS.has(key)) return false
	return Object.prototype.propertyIsEnumerable.call(object, key)
}

/**
 * Guard a property deletion (`delete obj.x`): only object keys can be removed. Arrays are rejected as
 * deleting an index would leave a gap, which member writes are careful never to create.
 */
function assertDeletableMember(object: any, property: any): void {
	if (BANNED_PROPS.has(String(property))) throw new Error(`Deletion of property "${property}" is not allowed`)
	if (Array.isArray(object))
		throw new Error('Deleting from an array is not allowed (use arrayFilter or arraySlice to remove items)')
	if (typeof object !== 'object') throw new Error(`Cannot delete property "${property}" of a ${typeof object}`)
}

/**
 * Expand a value used in a spread (`...value`) or iterated in `for...of` into an array of items.
 * Arrays, strings and other iterables are supported; anything else is an error, matching JS.
 */
function spreadIterable(value: any): any[] {
	if (value == null) throw new Error('Cannot spread a null or undefined value')
	if (Array.isArray(value)) return value
	if (typeof value === 'string') return Array.from(value)
	if (typeof value[Symbol.iterator] === 'function') return Array.from(value)
	throw new Error('Spread value is not iterable')
}

/**
 * Apply the `+` operator.
 *  - Default (Companion): coerce both operands to numbers, so `'a' + 1` is `NaN`.
 *  - `stringConcatenation` (buttons): prefer numeric addition, but when that yields `NaN` fall back to
 *    string concatenation, so `'a' + 1` is `'a1'` while `'1' + '2'` stays `3`.
 */
function applyAddition(left: any, right: any, stringConcatenation: boolean | undefined): any {
	const numeric = Number(left) + Number(right)
	if (!stringConcatenation || !Number.isNaN(numeric)) return numeric
	return left + right
}

/**
 * Mutate a value based on an assignment operator
 */
function mutateValueForAssignment(operator: unknown, leftValue: any, rightValue: any): any {
	switch (operator) {
		case '=':
			return rightValue
		case '*=':
			return Number(leftValue) * Number(rightValue)
		case '**=':
			return Number(leftValue) ** Number(rightValue)
		case '/=':
			return Number(leftValue) / Number(rightValue)
		case '%=':
			return Number(leftValue) % Number(rightValue)
		case '+=':
			return Number(leftValue) + Number(rightValue)
		case '-=':
			return Number(leftValue) - Number(rightValue)
		case '<<=':
			return Number(leftValue) << Number(rightValue)
		case '>>=':
			return Number(leftValue) >> Number(rightValue)
		case '&=':
			return Number(leftValue) & Number(rightValue)
		case '^=':
			return Number(leftValue) ^ Number(rightValue)
		case '|=':
			return Number(leftValue) | Number(rightValue)
		case '||=':
			return leftValue || rightValue
		case '??=':
			return leftValue ?? rightValue
		case '&&=':
			return leftValue && rightValue
		default:
			throw new Error(`Unsupported assignment operator "${operator}"`)
	}
}
