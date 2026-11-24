import path from 'node:path';
import { packageEmbeddingModel } from '../../scripts/embedding-model.mjs';
import { cp, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const directory = path.dirname(fileURLToPath(import.meta.url));

await packageEmbeddingModel(path.join(directory, 'dist', 'embedding-model'));

await build({
	entryPoints: {
		'embedding-worker': path.join(directory, 'src/semantic/worker.ts'),
		'auth-reset': path.join(directory, 'src/auth-reset.ts'),
		main: path.join(directory, 'src/main.ts'),
		'graphics-font-worker': path.join(directory, 'src/graphics/font-worker.ts'),
		'external-resolver-worker': path.join(directory, 'src/media/external-resolver-worker.ts'),
		'diagnostic-process': path.join(directory, 'src/playback/diagnostic-process.ts'),
		'credit-worker': path.join(directory, 'src/playback/credit-worker.ts'),
		'writer.worker': path.join(directory, 'src/repository/writer.worker.ts'),
		'backup-worker': path.join(directory, 'src/backup/worker.ts'),
		'migrate-worker': path.join(directory, 'src/db/migrate-worker.ts'),
		worker: path.join(directory, 'src/scheduling/worker.ts'),
	},
	outdir: path.join(directory, 'dist'),
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'node24',
	sourcemap: true,
	packages: 'external',
	alias: {
		'@moirai/shared/api-contracts': path.resolve(
			directory,
			'../../packages/shared/src/api-contracts.ts',
		),
		'@moirai/shared': path.resolve(directory, '../../packages/shared/src/index.ts'),
		'@moirai/ersatztv-contract': path.resolve(
			directory,
			'../../packages/ersatztv-contract/src/index.ts',
		),
	},
});

const assetOutput = path.join(directory, 'dist', 'assets');
await mkdir(assetOutput, { recursive: true });
await Promise.all([
	cp(path.join(directory, 'assets', 'dead-air.mp4'), path.join(assetOutput, 'dead-air.mp4')),
	cp(path.join(directory, 'assets', 'dead-air.json'), path.join(assetOutput, 'dead-air.json')),
	cp(path.join(directory, 'assets', 'weather'), path.join(assetOutput, 'weather'), { recursive: true }),
	cp(path.join(directory, 'assets', 'graphics-preview.jpg'), path.join(assetOutput, 'graphics-preview.jpg')),
	cp(path.join(directory, 'assets', 'graphics-watermark.png'), path.join(assetOutput, 'graphics-watermark.png')),
	cp(path.join(directory, 'assets', 'graphics-corner-bug.gif'), path.join(assetOutput, 'graphics-corner-bug.gif')),
]);
