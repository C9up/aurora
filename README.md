# @c9up/aurora

> Reactive UI runtime for the Ream framework — tagged-template DOM, signal-based state, isomorphic SSR + hydration, zero build step.

Part of **[Ream](https://github.com/C9up/ream)** — a Rust-powered Node.js framework. Independent, publishable package.

## Installation

```bash
pnpm add @c9up/aurora
ream configure @c9up/aurora
```

## Usage

`ream configure @c9up/aurora` registers the provider, puts the middleware that
binds `ctx.aurora` first in the router middleware, and writes
`config/aurora.ts`. By hand, that is:

```ts
// reamrc.ts
providers: [
  () => import('@c9up/aurora/provider'),
]
```

```ts
// start/kernel.ts
router.use([
  () => import('@c9up/aurora/middleware'),
  // ...the application's own router middleware
])
```

```ts
// config/aurora.ts
import { defineConfig } from '@c9up/aurora/server'

export default defineConfig({
  pages: {
    // Relative to the application root.
    root: 'resources/pages',
  },
  root: {
    tag: 'main',
    class: 'min-h-screen',
  },
  shared: async (ctx) => ({
    auth: { user: ctx.auth?.user ?? null },
    flash: ctx.session?.flashMessages?.all?.() ?? {},
    errors: ctx.session?.flashMessages?.get?.('errors') ?? {},
  }),
})
```

Controllers stay thin: they name a page and hand it props.

```ts
export default class DashboardController {
  async show({ aurora }) {
    return aurora.render('dashboard/show', {
      stats: await loadStats(),
    })
  }
}
```

## Reaching an element: `ref`

Bind `ref=${…}` to get the element a template made. Do not look it up by id or
selector: a selector can find another instance's element, or none.

```ts
import { component, html, onMount, ref } from '@c9up/aurora'

const Search = component(() => {
  const field = ref<HTMLInputElement>()
  onMount(() => field()?.focus())
  return html`<input ref=${field} type="search">`
})
```

`field()` is a signal of `HTMLInputElement | null`. It is filled once the element
is in the document, before any `onMount`, and is `null` on the server and after
the element has gone. An `effect` that reads it runs again when the element
arrives, for example when a slot shows it later.

Pass a function when there are several elements, such as the rows of a list. It is
called with each element, and what it returns is called when that element goes:

```ts
each(items, (item) => item.id, (item) => html`
  <li ref=${(el: HTMLElement) => {
    observer.observe(el)
    return () => observer.unobserve(el)
  }}>${() => item().name}</li>
`)
```

- A ref holds one element: bound to several, it holds the last one.
- Pass a ref to a child component as a prop, and the child binds it.
- In the function `onMount` returns, the ref may already be `null`: keep the
  element in a `const` if the teardown needs it.
- The server writes nothing for `ref=${…}` and never calls the function.

## Stopping what a component started: `onCleanup`

Register the end of a thing next to its start. `onCleanup` runs when the
component unmounts, or, inside an `effect` or a `memo`, before each re-run and
when it is disposed.

```ts
const Clock = component(() => {
  const now = signal(new Date())
  const timer = setInterval(() => now(new Date()), 1000)
  onCleanup(() => clearInterval(timer))
  return html`<time>${() => now().toLocaleTimeString()}</time>`
})
```

It returns a function that runs the cleanup at once, and only once:

```ts
const stop = onCleanup(() => socket.close())
// later, before the component unmounts
stop()
```

| | Where to call it | When it runs | On the server |
|---|---|---|---|
| `onCleanup(fn)` | setup, `onMount`, an effect, a memo, a list row | when that ends, or runs again | runs once the page is rendered |
| `onUnmount(fn)` | setup only, throws elsewhere | at unmount | never |
| the function `onMount` returns | in `onMount` | at unmount, if the hook ran | never |

Use `onCleanup` for what setup starts on both sides, and `onMount` for what only
a browser has, such as a listener on `window`. An error thrown by an `onCleanup`
function is swallowed, so that the other cleanups still run.

On the server, build a component inside another, or where it is shown. A page
function that is no component, and that builds one after an `await` or for
`renderToString(page())`, has to show it: if it does not, nothing ends it, and
what its setup started stays for as long as the server runs.

Called where nothing ends (an event handler, after an `await`, outside any
component), the function does not run by itself. A page served by aurora in
development warns about it in the console, once per place. With your own
bundler, set `globalThis.__AURORA_DEV__ = true` in development to get it.

### Listeners and timers: `on`, `interval`, `timeout`, `debounce`

The same things, with the cleanup already in them. They end with the component,
the effect or the list row they are started in.

```ts
// before
onMount(() => {
  const onKey = (event: KeyboardEvent) => { … }
  window.addEventListener('keydown', onKey)
  const timer = setInterval(read, 2000)
  return () => {
    window.removeEventListener('keydown', onKey)
    clearInterval(timer)
  }
})

// after, in the setup
on('window', 'keydown', (event) => { … })
interval(read, 2000)
```

```ts
// before
onMount(() => {
  const timer = setTimeout(() => saved(false), 3000)
  return () => clearTimeout(timer)
})

// after
timeout(() => saved(false), 3000)
```

```ts
// before
let timer
const onInput = () => {
  clearTimeout(timer)
  timer = setTimeout(search, 300)
}
onMount(() => () => clearTimeout(timer))

// after
const onInput = debounce(search, 300)
```

- `on(target, type, listener, options?)` takes `'window'`, `'document'`, any
  `EventTarget`, or a `ref`. It follows a ref: it listens when the element
  arrives and lets go when it leaves. The event is typed from the target and the
  name.
- `interval(fn, ms)` does not call an async `fn` again while it is pending.
- `timeout(fn, ms)` calls once.
- `debounce(fn, ms)` returns `fn` held back until `ms` after the last call, with
  `cancel()` and `flush()`. Once the component is gone it never calls.

The first three return a function that stops them early. None of them starts
anything on the server, so they need no `typeof window` around them: a
component's timers begin when it is mounted. Outside a component nothing ends
them but that function.

## Events: modifiers and shortcuts

Write in the event's name what a listener would start with:

```ts
html`<form @submit.prevent=${save}>
  <input @keydown.enter=${add} @keydown.escape=${clear}>
</form>`
```

| Modifier | |
|---|---|
| `.prevent` | calls `preventDefault()` |
| `.stop` | calls `stopPropagation()` |
| `.once` | only the first time |
| `.self` | only if the event started on this element, not inside it |
| `.enter` `.escape` (or `.esc`) `.space` `.tab` `.backspace` `.delete` `.up` `.down` `.left` `.right` `.home` `.end` `.pageup` `.pagedown` | on `keydown` and `keyup`: only for this key. Several mean any of them |
| `.mod` `.ctrl` `.meta` `.alt` `.shift` | on `keydown` and `keyup`: only while it is held. `mod` is Cmd on a Mac and Ctrl elsewhere |

They combine in any order: filters come first, so `@keydown.prevent.enter`
leaves the other keys alone. A key pressed to accept a character being composed
(Japanese, Chinese…) does not count. A name that ends in anything else is an
event of your own, listened to whole: `@app.saved`. On a gesture (`@longpress`,
`@pan`, `@swipe`), only `.once` applies.

`hotkey` is for the whole page, and ends with the component:

```ts
hotkey('mod+k', openSearch)
hotkey(['/', 'mod+f'], (event) => field()?.focus())
```

It takes the same names, plus letters, digits, signs, `f1` to `f12` and `plus`
for the `+` key. Write a sign as itself, not the keys that type it: `mod+?`, not
`mod+shift+/`, since each keyboard types it its own way. It wants exactly the keys
written, and prevents what the browser does with them. By default it does not
fire while an input method composes a character, nor again while the keys are
held, nor, without Ctrl, Cmd or Alt, while the person types in a field. The options `composing`, `repeat`, `typing`
and `prevent` change each of these.

A name aurora does not know is reported in the console in development.

## Loading data: `resource`

`resource` loads what a component shows, and keeps it up to date:

```ts
const query = signal('')
const logs = resource(
  () => ({ app: props.app, text: query() }),
  ({ app, text }, { signal }) => http.get<Log[]>(`/apps/${app}/logs`, { query: { text }, signal }),
  { every: 2000 },
)

html`${() => logs.loading() ? Spinner() : null}
  ${() => logs.data()?.map(line)}
  ${() => logs.error() ? Retry({ onClick: logs.reload }) : null}`
```

- The first function reads the signals the load depends on. When they change, it
  loads again and aborts the load that is out of date. Leave it out when there
  are none.
- It answers `null`, `undefined` or `false` to pause: `() => tab() === 'logs' && props.app`.
- `every` loads again that long after the last load ended, so loads never
  overlap. It waits while the page is hidden. Give a function to choose from the
  data: `(job) => job?.done ? null : 1000`.
- `initial` is data the server already gave: `{ initial: props.logs }`. The page
  shows it and makes no first load.
- `data` stays while another load runs and if it fails. A refresh that brings
  equal data re-renders nothing.
- `loading` is about a load someone waits for, not a refresh from `every`.
- Nothing loads on the server. Call it in a component's setup, so that it ends.

Use `resource` for what the page shows, which loads by itself. Use `command` for
what a person launches, once each time: save, delete, send. After a command
succeeds, `resource.reload()` brings the new state.

## Calling the server: `createApi` and `Service`

An app declares its client once, and its services extend a class:

```ts
// services/api.ts
import { createApi } from '@c9up/aurora/api'
import { redirect, storage } from '@c9up/aurora'

export const api = createApi({
  token: () => storage.get('token'), // leave it out with a cookie session
  onUnauthorized: () => redirect('/login'),
})
```

```ts
// services/client.ts
import { Service } from '@c9up/aurora/api'
import { api } from './api.js'

class ClientService extends Service {
  prefix = 'client'

  list() {
    return this.call<Client[]>('list') // the RPC method client.list
  }
  setPhoto(id: string, file: File) {
    return this.api.upload(`/clients/${id}/photo`, { file })
  }
}

export const clientService = new ClientService(api)
```

`ream make:page-service client` writes both files, `api` only when there is none,
and the service with `list()` alone: the other methods are yours to add. It is
JavaScript, as pages are; `--ts` writes TypeScript for an app that
compiles them. An app configured before this command existed adds
`() => import('@c9up/aurora/commands')` to `commands` in its `reamrc.ts`.

Without them, each service file repeats this before its first method:

```ts
const client = http.extend({ token: () => storage.get('token') })
const rpc = createRpcClient({ http: client })
```

- `api` is an `HttpClient` (`get`, `post`, `put`, `patch`, `delete`, `attempt`,
  `raw`) with `call(method, params)` and `notify` for RPC, sent to `/rpc` unless
  `rpcUrl` says otherwise.
- `call<T>()` says what you expect and checks nothing. Pass `{ parse }` to check.
- The verbs are on `this.api` so that a service can have an `upload` of its own.
- Give `command` a function, not the method, which would lose its `this`:
  `command((id, file) => clientService.setPhoto(id, file))`.
- A test gives a service another client:
  `new ClientService(Object.assign(createApi(), { call: async () => [] }))`.
- With TypeScript's `noImplicitOverride`, write `override prefix = 'client'`.

### When the session is over

`onUnauthorized` runs on an HTTP 401 and on ream's RPC code -32001, once for
requests refused together. The caller still gets the error. It does not run for a
403, for another origin, or for a request made with `{ onUnauthorized: false }`:
give that one to the sign-in form, whose 401 is about the password.

If your RPC handlers throw codes of their own, or use -32001 for something else,
say which errors count:

```ts
isUnauthorized: (error) => isRpcError(error) && error.code === -32000
```

A page that needs a session just loads what it shows:

```ts
const Clients = component(() => {
  const clients = resource(() => clientService.list())
  return html`
    ${() => clients.data()?.map((client) => html`<p>${client.name}</p>`)}
    ${() => clients.error() ? html`<p>${errorMessage(clients.error(), 'The clients could not be loaded')}</p>` : null}`
})
```

When the session is over, `list()` is refused, `onUnauthorized` sends the person
to `/login`, and `clients.error()` is set until the page is left. The page has no
check of its own.

### What to tell the person

```ts
const save = command((id: string, file: File) => clientService.setPhoto(id, file)).onFail((error) => {
  refused(fieldErrors(error))                          // { file: 'Too large' }
  notice(errorMessage(error, 'The photo was not saved'))
})
```

Both read REST and RPC errors and never throw. `errorMessage` gives the fallback
when there is nothing meant for a person: offline, a crash of the server. Without
a fallback it gives the word "Error", so write one. In a `form()`, give the
fields' messages to `setErrors`.

### Sending and saving files

```ts
const Documents = component(() => {
  const sending = signal<Upload<Doc> | null>(null)
  const notice = signal('')

  async function send(file: File) {
    const upload = api.upload<Doc>('/documents', { file, kind: 'invoice' })
    sending(upload)
    try {
      notice(`${(await upload).name} was sent`)
    } catch (error) {
      if (!isAbortError(error)) notice(errorMessage(error, 'The file was not sent'))
    } finally {
      sending(null)
    }
  }

  return html`
    <input type="file" @change=${(event: Event) => {
      const file = event.target instanceof HTMLInputElement ? event.target.files?.[0] : undefined
      if (file) void send(file)
    }}>
    ${() => {
      const upload = sending()
      return upload && html`
        <progress max="1" .value=${upload.progress}></progress>
        <button @click=${() => upload.abort()}>Cancel</button>`
    }}
    <p role="status">${notice}</p>`
})
```

- `progress` is a signal from 0 to 1. It is measured with `XMLHttpRequest`: where
  there is none (on the server), or with `credentials: 'omit'`, which it cannot
  honour, it stays at 0 until the file is sent.

```ts
await api.download(`/documents/${id}/download`, { filename: 'invoice.pdf' })
const { blob, type, name } = await api.blob(`/documents/${id}/download`) // to show it
saveFile('clients.csv', csv, 'text/csv') // what the page already has
```

- A field is a file, a text, a number, a boolean, or a list of those; `null` and
  `undefined` are left out. For several files, name the field as the server
  expects it: `{ 'photos[]': input.files }`.
- `download` saves under the server's name, else `filename`, else the end of the
  URL. A refusal rejects, and the page stays where it is.
- `upload`, `blob` and `download` are on every `HttpClient`, `http` included.
- To follow a body that is no form (a `Blob`, bytes), or to feed a component that
  takes a callback, give any request `onUploadProgress`:
  `api.put('/photo', file, { onUploadProgress: (fraction) => { … } })`. It goes
  from 0 to 1, and is never called where it cannot be measured: outside a
  browser, with `credentials: 'omit'`, for a `ReadableStream`. nebula's
  `FileDropzone` takes it as it is:
  `upload: (file, { signal, onProgress }) =>
  api.upload('/documents', { file }, { signal, onUploadProgress: onProgress })`.

## Style objects

`style=${…}` takes an object too. Each value is bound to its own property, and
the property says how much of the page a change touches:

```js
const y = new MotionValue(0)

html`
  <header style=${{
    opacity: y.interpolate([0, 200], [1, 0.2]), // drawn again, off the JS thread
    backgroundColor: () => (dirty() ? '#fef3c7' : '#ffffff'), // drawn again
    height: () => (open() ? 120 : 64), // laid out again
  }}>…</header>
  <main scroll-y=${y}>…</main>`
```

| Phase | Properties | When the value changes |
|---|---|---|
| draw | `opacity`, `translateX`, `translateY`, `scale`, `visible`, `backgroundColor`, `borderColor`, `borderRadius` | the element is drawn again, nothing is laid out |
| layout | `width`, `height`, `minWidth`, `minHeight`, `maxWidth`, `maxHeight`, `top`, `right`, `bottom`, `left`, `padding` and `margin` (and each side: `paddingTop`…), `gap` | the layout runs again, then drawing; no element is rebuilt |

- A value is a constant, or a signal or a function, followed on its own. Read
  the signal in the function, not while building the object: `opacity: o()`
  never changes.
- The first five draw properties also take a `MotionValue` or an interpolation
  of one. It animates off the JS thread, as with `motion=${…}`, which stays.
- A number is in px (dp on a phone); a layout property also takes a percentage
  (`'50%'`), and `'auto'` where CSS has it. `null` leaves the property to the
  classes.
- `translateX` and `translateY` are one CSS property, `translate`: a change of
  either writes both.
- The server writes the values as they are at that time, motion values included.
- Anything else throws `E_AURORA_INVALID_STYLE`: an unknown property (text
  `color` and rotation among them), another unit, `padding` beside
  `paddingTop`. A string, as before, sets any CSS: `style="…"`.
- orbit draws the same object on a phone, where a draw value costs no layout
  pass. `STYLE_PHASES` holds the table above.

## Dev live-reload (HMR)

Pages are dynamic-imported per request; aurora dev-busts the page module by mtime, but a page's **transitive** imports (components/layouts/services) stay cached until you restart. Enable graph-aware SSR HMR with [`hot-hook`](https://github.com/Julien-R44/hot-hook):

```bash
pnpm add -D hot-hook @hot-hook/runner
```

```jsonc
// package.json
{
  "scripts": {
    "dev": "hot-runner --node-args=--import=tsx --node-args=--import=hot-hook/register bin/server.ts"
  },
  "hotHook": { "boundaries": ["./resources/pages/*.js"] }
}
```

Editing a page or any component it imports now hot-reloads the SSR with no restart. **Point `boundaries` at page entries only** (`./resources/pages/*.js`, not `**/*.js`) — hot-hook requires boundary files to be dynamically imported, so a statically-imported component matched by the glob forces a full reload. aurora itself needs no change.

## Entry points

- `@c9up/aurora` — main API: reactive primitives (`signal`/`effect`/`html`/`component`/`ref`/`hydrate`) plus the client toolkit — `WebStorage`/`persistedSignal`, reactive browser signals (`prefersDark`/`online`/`windowSize`/…), SPA navigation (`navigate`/`queryParam`), `cookie`/`clipboard`/`share`, the `HttpClient` fetch wrapper, `command()` (async action + reactive loading/data/error), `form()` (reactive form controller; optional rune validation + rosetta i18n), `urlFor()` (isomorphic named-route URLs, paired with Ream's `router.namedManifest()`), `cn()` (zero-dependency Tailwind v4 class merge — `clsx` + `tailwind-merge` reimplemented; `extendTheme()` tells it the shadow and font-size names of your own `@theme`), and motion values (`MotionValue`, bound with `motion=${…}` / `scroll-y=${…}`: Web Animations on the compositor in the browser, the UI thread on a phone through orbit)
- `@c9up/aurora/api` — `createApi()` (one client for REST and RPC) and `Service`
- `@c9up/aurora/rpc` — `createRpcClient()` (JSON-RPC 2.0)
- `@c9up/aurora/provider` — Ream IoC provider
- `@c9up/aurora/services/main` — container service accessor
- `@c9up/aurora/relay` — realtime adapter
- `@c9up/aurora/ssr` — server-side rendering
- `@c9up/aurora/hydrate` — client hydration
- `@c9up/aurora/server` — server-only helpers and types (`AuroraManager`,
  `Pages`, `renderPage`, `serveAssets`, `SharedProps`, `SharedPropsResolver`)

## Server-rendered pages

Implemented in Aurora:

- provider + IoC service;
- `ctx.aurora.render(name, props, options)`;
- named page rendering from routes/controllers;
- shared props per request via `shared`;
- root tag/class customization;
- named-route manifest for `urlFor()`;
- asset/version marker in page data;
- SSR + hydration payload;
- page visits without a document reload (`visits: true`, with `@c9up/photon`):
  after the first load, links fetch the next page object as JSON and render it
  into the root; partial reloads, deferred props, history, a 409 reload on a
  stale `assetsVersion` and a 303 after a redirected mutation are photon's
  protocol. Controllers do not change.

Still intentionally tracked as remaining work:

- a frontend build integration: asset bundling, dev manifest and browser-asset HMR (SSR page-module HMR is available today via hot-hook — see [Dev live-reload](#dev-live-reload-hmr));
- generated page-name types.

## Security notes

- `renderPage()` isolates SSR cookies and route manifests per request. Pages can
  read `cookieState()` and `urlFor()` across async boundaries without leaking
  another concurrent request's state.
- `renderPage()` and `AuroraManager.render()` support request-level shared
  props via `shared`, plus root element customization via `rootTag`,
  `rootClass` or `config.aurora.root`.
- `HttpClient` does not send managed bearer/default `Authorization` headers to
  cross-origin absolute URLs by default. Set `allowCrossOriginAuth: true` only
  when the external origin is intentional and trusted, or pass an explicit
  per-request `Authorization` header.
- A live session belongs to the principal it was mounted for:
  `wireLiveEvents(router, live, identify)` answers 403 to any caller `identify`
  does not resolve to that owner, and `authorizeLiveChannel(live, identify)` is
  the matching relay authorizer for `live/:id`.
- The live event route reads `ctx.request.body()`, which holds the parsed JSON
  only once ream's body parser has run: keep
  `() => import('@c9up/ream/bodyparser_middleware')` in the router middleware of
  `start/kernel.ts` (a new application has it first). Without it every event
  answers 400.
- `redirect()`, `replace()` and `navigate()` reject `javascript:`, `vbscript:`
  and `data:` URLs.
- `auroraRoute()` is the low-level route helper. Prefer the provider /
  `ctx.aurora.render()` pipeline in an application with controllers.

## License

MIT
