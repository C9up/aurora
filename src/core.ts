/**
 * `@c9up/aurora/core` — the host-free core.
 *
 * Everything a component is written with, and nothing that needs a host: no
 * DOM, no Node module, no top-level await. The same component file runs on the
 * server (SSR), in the browser (the DOM renderer, `@c9up/aurora`) and on a
 * phone (a native renderer, which reads the `TemplateResult` these return and
 * builds native views). A renderer adds the host; this entry never does.
 *
 * `@c9up/aurora` re-exports all of it, so an existing app changes nothing.
 * Import from here in code that must run on every host.
 */

export {
	type ClassValue,
	clsx,
	cn,
	extendTheme,
	type ThemeScale,
	twMerge,
} from "./cn.js";
export type { Command } from "./command.js";
export { command } from "./command.js";
export {
	type Context,
	component,
	createContext,
	inject,
	onMount,
	onUnmount,
	provide,
} from "./component.js";
export {
	type Each,
	type EachItems,
	type EachOptions,
	each,
	isEach,
	type LazyOptions,
} from "./each.js";

// Not `export * as errors from`: React Native's Babel preset (what Metro runs
// over node_modules) does not transform an export namespace, and the bundle fails.
import * as errors from "./errors.js";

export type {
	FieldErrors,
	Form,
	FormField,
	FormOptions,
	FormSchema,
	FormValidate,
} from "./form.js";
export { form } from "./form.js";
/** What `@longpress`, `@pan` and `@swipe` hand their handler, in the browser as on the phone. */
export type { GestureEvent, GestureName } from "./gestures.js";
export { html, isTemplateResult } from "./html.js";
export { uid, withIdScope } from "./id.js";
/** Motion values: animated numbers bound with `motion=${…}` and `scroll-y=${…}`, on every host. */
export {
	type MotionDriver,
	MotionModel,
	MotionNode,
	type MotionStyle,
	type MotionTrack,
	MotionValue,
	motionDriver,
	readMotionStyle,
	type SpringOptions,
	setMotionDriver,
	type TimingOptions,
} from "./motion.js";
export {
	batch,
	effect,
	isSignal,
	memo,
	onCleanup,
	type ReadSignal,
	type Signal,
	signal,
	untrack,
} from "./reactive.js";
export { type Ref, ref } from "./ref.js";
export {
	countRerenders,
	type RerenderCounter,
	type RerenderEvent,
	type RerenderKind,
	type RerenderOptions,
} from "./rerenders.js";
export {
	type LoadContext,
	type Paused,
	type Resource,
	type ResourceOptions,
	resource,
} from "./resource.js";
/** Style objects: `style=${{ opacity, height… }}`, each value bound to the phase it touches. */
export {
	checkStyleValue,
	isMotionKey,
	isStyleObject,
	readStyleObject,
	STYLE_PHASES,
	type StyleBinding,
	type StyleEntry,
	type StyleKey,
	type StylePhase,
} from "./style.js";
export { type Debounced, debounce, interval, timeout } from "./timers.js";
export type { Disposer, TemplateResult } from "./types.js";
export { errors };
