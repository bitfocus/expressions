// colord is imported under a private alias ('colord-for-expressions' -> npm:colord) rather than the bare
// 'colord' package. `extend()` below mutates colord's module-level singleton (the shared Colord
// prototype and parser registry), and that singleton is per-resolved-package: importing under a
// different name gives us our own copy that nothing else dedupes with. Without the alias, this
// `extend()` would leak the `names` parser into every consumer's colord too - eg Companion's own
// colord would start accepting CSS colour keywords where it deliberately doesn't. Keep these on the
// alias; a bare 'colord' import here re-pollutes the global.
import { colord, extend, type AnyColor, type Colord } from 'colord-for-expressions'
import labPlugin from 'colord-for-expressions/plugins/lab'
import mixPlugin from 'colord-for-expressions/plugins/mix'
import namesPlugin from 'colord-for-expressions/plugins/names'
import { chargeCoercion, chargeText, type ExpressionContext } from './Budget.js'
import type { BuiltinFunction } from './ExpressionFunctions.js'

// `names` adds the CSS colour keywords ('red', 'rebeccapurple'), and `mix` backs colorMix() - which
// interpolates in CIE Lab, so `lab` has to be loaded too even though no Lab function is exposed here.
extend([namesPlugin, mixPlugin, labPlugin])

/**
 * Parse one channel of a colour model. Values may be plain numbers on the model's own scale
 * (`hsl(120, 50, 50)`), or the percentage strings CSS writes them as (`hsl(120, '50%', '50%')`);
 * `percentScale` is what 100% means for that channel. Anything unparseable gives null so each caller
 * can pick its own fallback. Out-of-range values are left to colord, which clamps them (and wraps hues).
 */
function parseChannel(ctx: ExpressionContext, value: unknown, percentScale: number): number | null {
	chargeCoercion(ctx, value)
	if (typeof value === 'string' && value.trim().endsWith('%')) {
		const percent = Number(value.trim().slice(0, -1))
		return Number.isFinite(percent) ? (percent / 100) * percentScale : null
	}

	// Values with no numeric form at all - a null-prototype object, or `{ toString: 5 }` - make Number()
	// throw rather than give NaN, and a throw here would take the whole expression down
	try {
		const num = Number(value)
		return Number.isFinite(num) ? num : null
	} catch (_e) {
		return null
	}
}

/** A garbled channel falls back to 0, so it drops out rather than invalidating the whole colour. */
function channel(ctx: ExpressionContext, value: unknown, percentScale: number): number {
	return parseChannel(ctx, value, percentScale) ?? 0
}

/** Alpha follows CSS in being a 0-1 fraction, and is fully opaque when omitted or unparseable. */
function alphaChannel(ctx: ExpressionContext, value: unknown): number {
	if (value === undefined || value === null) return 1
	return parseChannel(ctx, value, 1) ?? 1
}

/**
 * Companion stores colours as 24-bit `0xRRGGBB` numbers in a lot of places (that is what `combineRgb()`
 * produces), so those are accepted anywhere a colour is. Anything outside that range is not one of them,
 * and is rejected rather than guessed at - the 32-bit forms disagree about whether alpha leads or trails.
 */
function colorFromNumber(value: number): Colord | null {
	if (!Number.isInteger(value) || value < 0 || value > 0xffffff) return null

	return colord({ r: (value >> 16) & 0xff, g: (value >> 8) & 0xff, b: value & 0xff })
}

/**
 * Coerce a value into a colour, from any of the forms these functions accept: a CSS colour string
 * (`'#f00'`, `'rgb(255 0 0)'`, `'hsl(0, 100%, 50%)'`, `'red'`), a 24-bit number, or a component object
 * as returned by the `colorTo*` functions. Returns null when the value is not a colour.
 */
function toColor(ctx: ExpressionContext, value: unknown): Colord | null {
	chargeText(ctx, value)
	if (typeof value === 'number') return colorFromNumber(value)
	if (typeof value !== 'string' && (typeof value !== 'object' || value === null || Array.isArray(value))) return null

	// colord reads the channels off an object as it parses, so a hostile one (a getter that throws) throws
	// from in there - and a throw would take the whole expression down, not just this colour
	try {
		const color = colord(value as AnyColor)
		return color.isValid() ? color : null
	} catch (_e) {
		return null
	}
}

/** Formats a colour the way `colorTo*` and the manipulation functions hand it back. */
function toRgbString(color: Colord): string {
	// colord drops to the plain `rgb()` form when the colour is opaque
	return color.toRgbString()
}

/**
 * Build one of the colour-producing builtins. Called with a single argument it re-formats that colour,
 * whatever form it arrived in; called with the model's three channels it builds the colour from them,
 * taking an optional trailing alpha. Two arguments is neither, and fails the same way an unparseable
 * colour does.
 *
 * Every one of these returns a CSS colour string, so the result can be dropped into anything that takes
 * a colour - and reads the same as the equivalent literal typed inside a string.
 */
function buildColorFunction(
	fromChannels: (ctx: ExpressionContext, args: any[]) => AnyColor,
	format: (color: Colord) => string
): BuiltinFunction {
	return (ctx, ...args) => {
		if (args.length === 1) {
			const color = toColor(ctx, args[0])
			return color ? format(color) : null
		}

		// Otherwise every channel of the model has to be there; a short call is a mistake, not a colour
		if (args.length < 3) return null

		const color = colord(fromChannels(ctx, args))
		return color.isValid() ? format(color) : null
	}
}

/** Build one of the `colorTo*` functions, which decompose a colour into its channels. */
function buildColorConverter<T>(convert: (color: Colord) => T): BuiltinFunction {
	return (ctx, value): T | null => {
		const color = toColor(ctx, value)
		return color ? convert(color) : null
	}
}

/**
 * Build one of the colour manipulation functions. These all take a colour and hand back an `rgb()` /
 * `rgba()` string rather than preserving the format they were given, so the result is something every
 * consumer can read.
 */
function buildColorManipulator(
	manipulate: (ctx: ExpressionContext, color: Colord, ...args: any[]) => Colord
): BuiltinFunction {
	return (ctx, value, ...args): string | null => {
		const color = toColor(ctx, value)
		return color ? toRgbString(manipulate(ctx, color, ...args)) : null
	}
}

/** How far `colorLighten`/`colorDarken`/`colorSaturate` move a colour when the amount is left out. */
const DEFAULT_ADJUST_AMOUNT = 0.1

/** How much of the second colour `colorMix` takes when the ratio is left out. */
const DEFAULT_MIX_RATIO = 0.5

/**
 * The colour expression functions.
 *
 * The producing half (`rgb`, `hsl`, `hsv`) mirrors the CSS colour functions, so `rgb(255, 0, 0)` written
 * as an expression and `"rgb(255, 0, 0)"` written inside a string mean the same thing. Models CSS has no
 * function for (`hsv`) take their own channels but hand back the equivalent `rgb()` string, so every
 * result is a colour any consumer parses.
 *
 * Called with a single argument instead of channels, each of them converts: `hsl('#336699')` is that
 * colour written as `hsl()`. The parsing half (`colorTo*`) goes the other way, splitting a colour into an
 * object of its channels.
 *
 * Anywhere a colour is taken, it may be a CSS colour string in any of the formats above (plus hex and the
 * CSS colour keywords), a 24-bit `0xRRGGBB` number, or a channel object from one of the `colorTo*`
 * functions. Values that are not colours give null.
 */
export const COLOR_FUNCTIONS: Record<string, BuiltinFunction> = {
	// Producing colour strings
	rgb: buildColorFunction(
		(ctx, [r, g, b, a]) => ({
			r: channel(ctx, r, 255),
			g: channel(ctx, g, 255),
			b: channel(ctx, b, 255),
			a: alphaChannel(ctx, a),
		}),
		toRgbString
	),
	hsl: buildColorFunction(
		(ctx, [h, s, l, a]) => ({
			h: channel(ctx, h, 360),
			s: channel(ctx, s, 100),
			l: channel(ctx, l, 100),
			a: alphaChannel(ctx, a),
		}),
		(color) => color.toHslString()
	),
	hsv: buildColorFunction(
		(ctx, [h, s, v, a]) => ({
			h: channel(ctx, h, 360),
			s: channel(ctx, s, 100),
			v: channel(ctx, v, 100),
			a: alphaChannel(ctx, a),
		}),
		toRgbString
	),

	// Parsing colour strings into their channels
	colorToRgb: buildColorConverter((color) => color.toRgb()),
	colorToHsl: buildColorConverter((color) => color.toHsl()),
	colorToHsv: buildColorConverter((color) => color.toHsv()),
	colorToHex: buildColorConverter((color) => color.toHex()),
	isColor: (ctx, value) => toColor(ctx, value) !== null,

	// Manipulating colours
	colorAlpha: buildColorManipulator((ctx, color, a) => color.alpha(alphaChannel(ctx, a))),
	colorLighten: buildColorManipulator((ctx, color, amount) =>
		color.lighten(parseChannel(ctx, amount, 1) ?? DEFAULT_ADJUST_AMOUNT)
	),
	colorDarken: buildColorManipulator((ctx, color, amount) =>
		color.darken(parseChannel(ctx, amount, 1) ?? DEFAULT_ADJUST_AMOUNT)
	),
	// A negative amount desaturates
	colorSaturate: buildColorManipulator((ctx, color, amount) =>
		color.saturate(parseChannel(ctx, amount, 1) ?? DEFAULT_ADJUST_AMOUNT)
	),
	colorInvert: buildColorManipulator((_ctx, color) => color.invert()),
	colorMix: (ctx, a, b, ratio) => {
		const from = toColor(ctx, a)
		const to = toColor(ctx, b)
		if (!from || !to) return null

		return toRgbString(from.mix(to, parseChannel(ctx, ratio, 1) ?? DEFAULT_MIX_RATIO))
	},
	/** Whether a colour is dark enough to want light text on top of it */
	colorIsDark: buildColorConverter((color) => color.isDark()),
}

// `rgba()`/`hsla()` are the same functions as `rgb()`/`hsl()` in CSS, and are accepted here too so that
// an expression can be written either way round
COLOR_FUNCTIONS.rgba = COLOR_FUNCTIONS.rgb
COLOR_FUNCTIONS.hsla = COLOR_FUNCTIONS.hsl
