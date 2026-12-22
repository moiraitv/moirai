import { getQuickJS, shouldInterruptAfterDeadline, type QuickJSDeferredPromise } from 'quickjs-emscripten';

/** A weather parser receives a single body and location context with no HTTP bridge. */
interface WeatherMessage {
	type: 'weather';
	text: string;
	context: string;
	script: string;
	timeoutMs: number;
}

/** A networkless graphics script receives only JSON values supplied by the parent. */
interface GraphicsMessage {
	type: 'graphics';
	script: string;
	input: string;
	timeoutMs: number;
}

/** Resolver initialization and HTTP responses from the trusted parent process. */
type Message = { type: 'start'; check: boolean; input: string; script: string; timeoutMs: number }
	| { type: 'http'; id: number; response: { status: number; text: string } | null } | WeatherMessage | GraphicsMessage;

/** Isolate a single invocation. Only plain values can cross the HTTP bridge. */
async function run(message: Extract<Message, { type: 'start' }>): Promise<void> {
	const quickjs = await getQuickJS();
	const runtime = quickjs.newRuntime();
	runtime.setMemoryLimit(24 * 1024 * 1024);
	runtime.setMaxStackSize(256 * 1024);
	runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + message.timeoutMs));
	const vm = runtime.newContext();
	const requests = new Map<number, QuickJSDeferredPromise>();
	let nextId = 0;
	// Top-level script code must not make requests while discovering an optional hook.
	let allowHttp = !message.check;

	const get = vm.newFunction('get', url => {
		const result = vm.newPromise();
		const id = ++nextId;
		// Check the length in the isolate before copying attacker-controlled strings.
		const valid = vm.unwrapResult(vm.evalCode('(value) => typeof value === "string" && value.length <= 4096'));
		const check = vm.unwrapResult(vm.callFunction(valid, vm.undefined, url));
		const accepted = vm.eq(check, vm.true);
		check.dispose();
		valid.dispose();
		if (allowHttp && accepted && requests.size < 4) {
			requests.set(id, result);
			process.send?.({ type: 'get', id, url: vm.getString(url) });
		}
		else {
			const error = vm.newError('Invalid resolver request');
			result.reject(error);
			error.dispose();
		}
		return result.handle;
	});
	const http = vm.newObject();
	vm.setProp(http, 'get', get);
	vm.setProp(vm.global, 'http', http);
	http.dispose();
	get.dispose();

	/** Pump only jobs belonging to this invocation. The parent also enforces the wall deadline. */
	function pump(): void {
		const jobs = runtime.executePendingJobs();
		if (jobs.error) {
			jobs.error.dispose();
			process.send?.({ type: 'failed' });
		}
	}

	process.on('message', (incoming: Message) => {
		if (incoming.type !== 'http') {
			return;
		}
		const pending = requests.get(incoming.id);
		if (!pending) {
			return;
		}
		requests.delete(incoming.id);
		if (incoming.response) {
			const response = vm.newObject();
			const status = vm.newNumber(incoming.response.status);
			const body = vm.newString(incoming.response.text);
			vm.setProp(response, 'status', status);
			vm.setProp(response, 'text', body);
			pending.resolve(response);
			status.dispose();
			body.dispose();
			response.dispose();
		}
		else {
			const error = vm.newError('Resolver HTTP request failed');
			pending.reject(error);
			error.dispose();
		}
		pending.dispose();
		pump();
	});

	// Capture built-ins before evaluating the script and bound the result before it leaves WASM.
	const normalize = vm.unwrapResult(vm.evalCode(`(() => {
		if (${message.check}) {
			return async (check, input) => {
				if (typeof check !== 'function') {
					return 'missing';
				}
				const value = await check(input);
				return value === true ? 'true' : value === false ? 'false' : 'null';
			};
		}
		const stringify = JSON.stringify;
		const isInteger = Number.isSafeInteger;
		return async (resolver, input) => {
			const result = await resolver(input);
			const url = result?.url;
			const expiry = result?.expiresAt;
			if (typeof url !== 'string' || !url.length || url.length > 4096
				|| (expiry !== undefined && (!isInteger(expiry) || expiry <= 0))) {
				throw new Error('Invalid resolver result');
			}
			return '[' + stringify(url) + ',' + (expiry === undefined ? 'null' : expiry) + ']';
		};
	})()`));
	const entry = message.check ? 'typeof checkAvailability === "function" ? checkAvailability : undefined' : 'resolve';
	const resolver = vm.unwrapResult(vm.evalCode(`"use strict";\n${message.script}\n;${entry}`));
	allowHttp = !message.check || vm.typeof(resolver) === 'function';
	const input = vm.newString(message.input);
	const result = vm.unwrapResult(vm.callFunction(normalize, vm.undefined, resolver, input));
	const complete = vm.resolvePromise(result);
	pump();
	const settled = await complete;
	if (settled.error) {
		settled.error.dispose();
		process.send?.({ type: 'failed' });
		return;
	}

	const output = vm.getString(settled.value);
	process.send?.({ type: 'result', output });
}

/** Run both weather products independently and cap each serialized result inside the VM. */
async function runWeather(message: WeatherMessage): Promise<void> {
	const runtime = (await getQuickJS()).newRuntime();
	runtime.setMemoryLimit(24 * 1024 * 1024);
	runtime.setMaxStackSize(256 * 1024);
	const vm = runtime.newContext();
	const run = vm.unwrapResult(vm.evalCode(`(() => {
		const stringify = JSON.stringify;
		const parse = JSON.parse;
		return (parser, text, context) => {
			if (typeof parser !== 'function') {
				return '';
			}
			const result = stringify(parser(text, parse(context)));
			return typeof result === 'string' && result.length <= 16384 ? result : '';
		};
	})()`));
	const text = vm.newString(message.text);
	const context = vm.newString(message.context);
	const output: Array<string | null> = [];
	for (const name of ['parseCurrent', 'parseDaily']) {
		runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + message.timeoutMs));
		const program = vm.evalCode(`(() => { "use strict";
${message.script}
;return typeof ${name} === 'function' ? ${name} : undefined; })()`);
		if (program.error) {
			program.error.dispose();
			output.push(null);
			continue;
		}
		const result = vm.callFunction(run, vm.undefined, program.value, text, context);
		program.value.dispose();
		if (result.error) {
			result.error.dispose();
			output.push(null);
		}
		else {
			output.push(vm.getString(result.value) || null);
			result.value.dispose();
		}
	}

	process.send?.({ type: 'result', output });
}

/** Evaluate one synchronous renderer, then rasterize its bounded SVG in this disposable helper. */
async function runGraphics(message: GraphicsMessage): Promise<void> {
	// The source worker uses Node's type stripping, while esbuild bundles the production import.
	const { customSvgLimits, rasterCustomSvg } = import.meta.url.endsWith('.ts')
		? await import(new URL('../graphics/custom-svg.ts', import.meta.url).href) as typeof import('../graphics/custom-svg.js')
		: await import('../graphics/custom-svg.js');
	const runtime = (await getQuickJS()).newRuntime();
	runtime.setMemoryLimit(24 * 1024 * 1024);
	runtime.setMaxStackSize(256 * 1024);
	runtime.setInterruptHandler(shouldInterruptAfterDeadline(Date.now() + message.timeoutMs));
	const vm = runtime.newContext();
	const invoke = vm.unwrapResult(vm.evalCode(`(() => {
		const parse = JSON.parse;
		return (render, input) => {
			const [context, response] = parse(input);
			const svg = render(context, response);
			return typeof svg === 'string' && svg.length <= ${customSvgLimits.bytes} ? svg : '';
		};
	})()`));
	const render = vm.unwrapResult(vm.evalCode(`"use strict";\n${message.script}\n;render`));
	const input = vm.newString(message.input);
	const result = vm.unwrapResult(vm.callFunction(invoke, vm.undefined, render, input));
	const svg = vm.getString(result);
	result.dispose();
	input.dispose();
	render.dispose();
	invoke.dispose();
	vm.dispose();
	runtime.dispose();

	try {
		const png = await rasterCustomSvg(svg);
		process.send?.({ type: 'result', output: png.toString('base64') });
	}
	catch (error) {
		const timedOut = error instanceof Error && /timeout|timed out/iu.test(error.message);
		process.send?.({ type: timedOut ? 'render-timeout' : 'invalid-svg' });
	}
}

process.once('message', (message: Message) => {
	if (message.type === 'start') {
		void run(message).catch(() => process.send?.({ type: 'failed' }));
	}
	else if (message.type === 'weather') {
		void runWeather(message).catch(() => process.send?.({ type: 'failed' }));
	}
	else if (message.type === 'graphics') {
		void runGraphics(message).catch(() => process.send?.({ type: 'failed' }));
	}
});
