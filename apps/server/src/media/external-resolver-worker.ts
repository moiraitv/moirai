import { getQuickJS, shouldInterruptAfterDeadline, type QuickJSDeferredPromise } from 'quickjs-emscripten';

/** Resolver initialization and HTTP responses from the trusted parent process. */
type Message = { type: 'start'; input: string; script: string; timeoutMs: number }
	| { type: 'http'; id: number; response: { status: number; text: string } | null };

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

	const get = vm.newFunction('get', url => {
		const result = vm.newPromise();
		const id = ++nextId;
		// Check the length in the isolate before copying attacker-controlled strings.
		const valid = vm.unwrapResult(vm.evalCode('(value) => typeof value === "string" && value.length <= 4096'));
		const check = vm.unwrapResult(vm.callFunction(valid, vm.undefined, url));
		const accepted = vm.eq(check, vm.true);
		check.dispose();
		valid.dispose();
		if (accepted && requests.size < 4) {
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
	const resolver = vm.unwrapResult(vm.evalCode(`"use strict";\n${message.script}\n;resolve`));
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

process.once('message', (message: Message) => {
	if (message.type === 'start') {
		void run(message).catch(() => process.send?.({ type: 'failed' }));
	}
});
