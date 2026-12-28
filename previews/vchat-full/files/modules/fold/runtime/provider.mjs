import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';

export function offlineProvider(prompt) {
  const models = createModels();
  const faux = fauxProvider({ tokensPerSecond: 26, tokenSize: { min: 1, max: 2 } });
  models.setProvider(faux.provider);
  const raw = typeof prompt.content === 'string'
    ? prompt.content
    : [
        `[图片 ×${prompt.content.filter(p => p.type === 'image').length}]`,
        ...prompt.content.filter(p => p.type === 'text').map(p => p.text),
      ].filter(Boolean).join(' ');
  const echo = Array.from(raw).slice(0, 160).join('');
  faux.setResponses([fauxAssistantMessage('离线回声 · ' + echo + (echo === raw ? '' : '…'))]);
  return {
    model: faux.getModel(),
    stream: (model, context, options) => models.streamSimple(model, context, options),
  };
}
