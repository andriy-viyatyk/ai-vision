# Demo page

Run `npm run build` in the package root, serve the package root with any static server
(for example `python -m http.server`), and open `/examples/demo-page/`. The page imports the emitted
ESM files from `../../dist` and has no bundler. Browsers do not load ES modules from `file://`.

The page exposes a small task model through `window.__aiVision`, describes it, mounts a loopback
`createRemoteProxy`, and sends the call-console paths through `resolveCall`.
