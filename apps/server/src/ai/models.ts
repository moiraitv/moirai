import type { AiProvider } from '@moirai/shared';

/** OpenAI's GPT-6.2 Sol API model ID. */
export const GPT_6_2_SOL = 'gpt-6.2-sol';
/** OpenRouter's October 17 snapshot of DeepSeek V4.1 Flash. */
export const DEEPSEEK_V4_1_FLASH_1017 = 'deepseek/deepseek-v4.1-flash-1017';
/** xAI's Grok 4.7 API model ID. */
export const GROK_4_7 = 'grok-4.7';

/** Default model IDs for hosted profiles that follow Moirai's recommendations. */
export const recommendedAiModels = {
	openai: GPT_6_2_SOL,
	anthropic: 'claude-sonnet-5-5',
	xai: GROK_4_7,
	openrouter: DEEPSEEK_V4_1_FLASH_1017,
} as const satisfies Record<Exclude<AiProvider, 'custom'>, string>;

/** OpenRouter DeepSeek models tuned for strict JSON responses with reasoning disabled. */
export const openRouterDeepSeekModels: readonly string[] = [
	DEEPSEEK_V4_1_FLASH_1017,
	'deepseek/deepseek-v4-pro-0813',
];
