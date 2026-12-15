/**
 * `@longpress`, `@pan` and `@swipe` in the browser, recognized from pointer
 * events the way orbit-host recognizes them on the phone
 * (orbit/crates/orbit-host/src/gesture.rs): the same thresholds, the same
 * payloads, so one template and one handler serve both.
 *
 * - `@longpress`: after 500 ms held within 10 px; the release fires no click.
 * - `@pan`: once the finger moves past 10 px, `{ phase, dx, dy, vx, vy }`
 *   (px, px/s) on `start`, each `move`, and `end` or `cancel`; the click is
 *   cancelled.
 * - `@swipe`: a pan released faster than 500 px/s, `{ direction, vx, vy }`.
 *
 * Every payload says where the finger is: `locationX`, `locationY` in the
 * element that listens, `pageX`, `pageY` in the page. A pan's `start` gives
 * where the finger came down. `@click` stays the DOM's click (a keyboard
 * activates it too), given `locationX` and `locationY` beside its own fields.
 *
 * Touch, mouse (main button) and pen alike. An element listening to `@pan` is
 * given `touch-action: none`, one listening to `@swipe` alone `pan-y`, unless
 * its style already sets one: the page does not scroll under a pan.
 */

/** The distance (px) a pointer moves before a press becomes a pan. */
const SLOP = 10;
/** How long (ms) a press is held to become a long press. */
const LONG_PRESS_MS = 500;
/** The speed (px/s) a pan must end with to be a swipe. */
const SWIPE_SPEED = 500;
/** The span (ms) of recent moves the release velocity is taken over. */
const VELOCITY_WINDOW_MS = 100;

export type GestureName = "longpress" | "pan" | "swipe";

type Handler = (event: GestureEvent) => void;

/** What a gesture handler receives: its type, where the finger is, the gesture's numbers. */
export type GestureEvent = {
	type: GestureName;
	pageX: number;
	pageY: number;
	locationX: number;
	locationY: number;
	phase?: "start" | "move" | "end" | "cancel";
	dx?: number;
	dy?: number;
	vx?: number;
	vy?: number;
	direction?: "left" | "right" | "up" | "down";
};

type Sample = { t: number; x: number; y: number };

type Active = {
	id: number;
	start: Sample;
	samples: Sample[];
	/** `cancelled`: moved past the slop with no pan to claim it; waits for the release. */
	state: "pending" | "longpressed" | "panning" | "cancelled";
	timer: ReturnType<typeof setTimeout> | undefined;
	/** Set once the click to come is not one; called at the release. */
	swallowing: (() => void) | null;
	stop: () => void;
};

type Recognizer = {
	handlers: Map<GestureName, Set<Handler>>;
	active: Active | null;
	detach: () => void;
};

const recognizers = new WeakMap<Element, Recognizer>();
/** Pointer-downs an inner element already took: the nearest listener wins, as on the phone. */
const taken = new WeakSet<Event>();

export function isGestureName(name: string): name is GestureName {
	return name === "longpress" || name === "pan" || name === "swipe";
}

/** Listen to a gesture on `el`; returns the disposer. */
export function bindGesture(
	el: Element,
	name: GestureName,
	handler: Handler,
): () => void {
	let recognizer = recognizers.get(el);
	if (!recognizer) {
		recognizer = recognize(el);
		recognizers.set(el, recognizer);
	}
	const set = recognizer.handlers.get(name) ?? new Set<Handler>();
	recognizer.handlers.set(name, set);
	set.add(handler);
	setTouchAction(el, recognizer);
	const owner = recognizer;
	return () => {
		set.delete(handler);
		if (set.size === 0) owner.handlers.delete(name);
		if (owner.handlers.size === 0) {
			owner.detach();
			recognizers.delete(el);
		}
	};
}

/** The clicks given a location here, so each listener may set its own. */
const located = new WeakSet<Event>();

/**
 * `locationX`, `locationY` on a DOM click: where it is in the element that
 * listens. Set again for each listener as the click bubbles, so a parent's
 * listener reads its own element's frame, not the child's. A location the
 * event already carries (not set here) is left as it is.
 */
export function withLocation(event: Event, el: Element): void {
	if (!(event instanceof MouseEvent)) return;
	if ("locationX" in event && !located.has(event)) return;
	const box = el.getBoundingClientRect();
	located.add(event);
	Object.defineProperties(event, {
		locationX: { value: event.clientX - box.left, configurable: true },
		locationY: { value: event.clientY - box.top, configurable: true },
	});
}

function setTouchAction(el: Element, recognizer: Recognizer): void {
	if (!(el instanceof HTMLElement || el instanceof SVGElement)) return;
	const ours = el.dataset.auroraTouchAction;
	// The author's own touch-action wins; ours is updated as listeners change.
	if (ours === undefined && el.style.touchAction !== "") return;
	const value = recognizer.handlers.has("pan")
		? "none"
		: recognizer.handlers.has("swipe")
			? "pan-y"
			: "";
	el.style.touchAction = value;
	if (value === "") delete el.dataset.auroraTouchAction;
	else el.dataset.auroraTouchAction = value;
}

function recognize(el: Element): Recognizer {
	const recognizer: Recognizer = {
		handlers: new Map(),
		active: null,
		detach: () => {
			el.removeEventListener("pointerdown", onDown);
			end(null);
			if (el instanceof HTMLElement || el instanceof SVGElement) {
				if (el.dataset.auroraTouchAction !== undefined) {
					el.style.touchAction = "";
					delete el.dataset.auroraTouchAction;
				}
			}
		},
	};

	const has = (name: GestureName) => recognizer.handlers.has(name);
	const emit = (name: GestureName, at: Sample, data: Partial<GestureEvent>) => {
		const box = el.getBoundingClientRect();
		const event: GestureEvent = {
			type: name,
			...data,
			pageX: at.x + window.scrollX,
			pageY: at.y + window.scrollY,
			locationX: at.x - box.left,
			locationY: at.y - box.top,
		};
		for (const handler of [...(recognizer.handlers.get(name) ?? [])])
			handler(event);
	};

	function onDown(event: Event): void {
		if (!(event instanceof PointerEvent) || taken.has(event)) return;
		if (!event.isPrimary) return;
		if (event.pointerType === "mouse" && event.button !== 0) return;
		taken.add(event);
		end(null);
		const start = { t: event.timeStamp, x: event.clientX, y: event.clientY };
		const onMove = (e: Event) => {
			if (e instanceof PointerEvent && e.pointerId === active.id) moved(e);
		};
		const onUp = (e: Event) => {
			if (e instanceof PointerEvent && e.pointerId === active.id) released(e);
		};
		const onCancel = (e: Event) => {
			if (e instanceof PointerEvent && e.pointerId === active.id) end(e);
		};
		const active: Active = {
			id: event.pointerId,
			start,
			samples: [start],
			state: "pending",
			timer: undefined,
			swallowing: null,
			stop: () => {
				window.removeEventListener("pointermove", onMove);
				window.removeEventListener("pointerup", onUp);
				window.removeEventListener("pointercancel", onCancel);
				clearTimeout(active.timer);
				active.swallowing?.();
			},
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
		window.addEventListener("pointercancel", onCancel);
		if (has("longpress")) {
			active.timer = setTimeout(() => {
				if (recognizer.active !== active || active.state !== "pending") return;
				active.state = "longpressed";
				active.swallowing = swallowClick(el);
				emit("longpress", active.start, {});
			}, LONG_PRESS_MS);
		}
		recognizer.active = active;
	}

	function moved(event: PointerEvent): void {
		const active = recognizer.active;
		if (!active) return;
		const now = { t: event.timeStamp, x: event.clientX, y: event.clientY };
		record(active.samples, now);
		const dx = now.x - active.start.x;
		const dy = now.y - active.start.y;
		if (active.state === "pending" && Math.hypot(dx, dy) > SLOP) {
			// Past the slop, the press is over: no click on release.
			active.swallowing ??= swallowClick(el);
			clearTimeout(active.timer);
			if (!has("pan") && !has("swipe")) {
				active.state = "cancelled";
				return;
			}
			active.state = "panning";
			if (has("pan"))
				emit("pan", active.start, { phase: "start", dx, dy, vx: 0, vy: 0 });
		} else if (active.state === "panning" && has("pan")) {
			const [vx, vy] = velocity(active.samples);
			emit("pan", now, { phase: "move", dx, dy, vx, vy });
		}
	}

	function released(event: PointerEvent): void {
		const active = recognizer.active;
		if (!active) return;
		recognizer.active = null;
		active.stop();
		if (active.state !== "panning") return;
		const now = { t: event.timeStamp, x: event.clientX, y: event.clientY };
		record(active.samples, now);
		const dx = now.x - active.start.x;
		const dy = now.y - active.start.y;
		const [vx, vy] = velocity(active.samples);
		if (has("pan")) emit("pan", now, { phase: "end", dx, dy, vx, vy });
		if (!has("swipe")) return;
		const horizontal = Math.abs(vx) >= Math.abs(vy);
		if ((horizontal ? Math.abs(vx) : Math.abs(vy)) < SWIPE_SPEED) return;
		const direction = horizontal
			? vx > 0
				? "right"
				: "left"
			: vy > 0
				? "down"
				: "up";
		emit("swipe", now, { direction, vx, vy });
	}

	/** Drop the gesture under way; a pan is cancelled. */
	function end(event: PointerEvent | null): void {
		const active = recognizer.active;
		if (!active) return;
		recognizer.active = null;
		active.stop();
		if (active.state !== "panning" || !has("pan")) return;
		const at = event
			? { t: event.timeStamp, x: event.clientX, y: event.clientY }
			: (active.samples[active.samples.length - 1] ?? active.start);
		emit("pan", at, {
			phase: "cancel",
			dx: at.x - active.start.x,
			dy: at.y - active.start.y,
			vx: 0,
			vy: 0,
		});
	}

	el.addEventListener("pointerdown", onDown);
	return recognizer;
}

/**
 * Add a sample, keeping only the last `VELOCITY_WINDOW_MS` of them (at least
 * two): the velocity is taken over what is left.
 */
function record(samples: Sample[], now: Sample): void {
	samples.push(now);
	while (
		samples.length > 2 &&
		now.t - (samples[0]?.t ?? now.t) > VELOCITY_WINDOW_MS
	)
		samples.shift();
}

function velocity(samples: readonly Sample[]): [number, number] {
	const first = samples[0];
	const last = samples[samples.length - 1];
	if (!first || !last) return [0, 0];
	const dt = (last.t - first.t) / 1000;
	if (dt <= 0) return [0, 0];
	return [(last.x - first.x) / dt, (last.y - first.y) / dt];
}

/**
 * The click the browser sends after this press, inside `el`, is not one: a
 * long press or a pan took it. Returns what to call at the release: the
 * swallowing stops at the next press, or a moment after the release.
 */
function swallowClick(el: Element): () => void {
	const swallow = (event: Event) => {
		if (event.target instanceof Node && el.contains(event.target)) {
			event.stopPropagation();
			event.preventDefault();
		}
		done();
	};
	const done = () => {
		window.removeEventListener("click", swallow, true);
		window.removeEventListener("pointerdown", done, true);
		clearTimeout(timer);
	};
	let timer: ReturnType<typeof setTimeout> | undefined;
	window.addEventListener("click", swallow, true);
	window.addEventListener("pointerdown", done, true);
	// The click follows the pointerup within the same input: a moment is plenty.
	return () => {
		timer ??= setTimeout(done, 300);
	};
}
