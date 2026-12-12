/** cc-switch model-fetch.ts maps the Claude Key field to the model endpoint's authentication. */
export function claudeModelFetchApiFormat(apiFormat: string | undefined, apiKeyField?: string): string | undefined {
  if (apiFormat === 'gemini_native') return 'google-generative-ai';
  if ((apiFormat === undefined || apiFormat === 'anthropic') && apiKeyField === 'ANTHROPIC_API_KEY') {
    return 'anthropic-messages';
  }
  return undefined;
}
