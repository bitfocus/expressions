# @companion-app/expressions

Parser and evaluator for [Bitfocus Companion](https://bitfocus.io/companion)'s expression dialect.

This package parses Companion expressions (a sandboxed JavaScript-like language with `$(label:name)`
variable references) into an AST and evaluates them against a set of variables and builtin functions.

> **Writing expressions?** If you're looking for documentation on the expression _language_ itself —
> syntax, operators, available functions — see the user guide:
> <https://companion.free/user-guide/beta/expressions/>
>
> The rest of this README covers using the library programmatically.

## Installation

```sh
yarn add @companion-app/expressions
```

## Usage

```ts
import { ParseExpression, ResolveExpression } from '@companion-app/expressions'

// 1. Parse an expression into an AST. This validates the syntax and rejects
//    anything the evaluator does not support, throwing on invalid input.
const node = ParseExpression('`${$(internal:time_hms)} — ${round($(my:temperature))}`')

// 2. Provide variable values. The callback is invoked for each `$(label:name)` reference.
const variables: Record<string, string | number> = {
	'internal:time_hms': '12:34:56',
	'my:temperature': 21.4,
}

// 3. Evaluate.
const result = ResolveExpression(node, {
	unknownVariableValue: undefined,
	getVariableValue: (variableId) => variables[variableId],
	parseVariables: null,
})

console.log(result) // "12:34:56 — 21"
```

### Execution limits

Evaluation is sandboxed and bounded. `ResolveExpression` accepts an options object to tune the budget
(useful for cheap, hot paths):

```ts
ResolveExpression(node, {
	...options,
	maxOperations: 10_000, // loop iterations + function calls before aborting
	maxCallDepth: 50, // closure call-stack depth before aborting
})
```

Builtins, spreads and coercions also charge for the work they do, at 100 elements per operation. An element
is an array item or object value copied or walked, or a character of text read or produced. So repeatedly
doubling a string, or calling `toUpperCase` on a large one in a loop, runs out of budget instead of
allocating gigabytes. Normal button text costs next to nothing. 100 is a rough pick, about the cost of one
loop iteration. At the default budget it lets you build about 3k items or characters by appending in a loop.

## API

- `ParseExpression(expression)` — parse + validate a string into an AST node (`SomeExpressionNode`). Throws on invalid syntax.
- `ValidateExpression(node)` — validate an already-parsed acorn AST against the allowed dialect (used internally by `ParseExpression`).
- `ResolveExpression(node, options)` — evaluate a parsed AST and return its value.
- `BuiltinFunctionNames` — the names of the builtin functions.

## Development

```sh
corepack enable
yarn install
yarn build   # type-check + emit dist/
yarn unit    # run the vitest suite
yarn lint    # eslint
```

## License

MIT
