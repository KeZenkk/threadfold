import { createModels, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';

export function offlineProvider(prompt) {
  const models = createModels();
  const faux = fauxProvider({ tokensPerSecond: 26, tokenSize: { min: 1, max: 2 } });
  models.setProvider(faux.provider);
  const echo = Array.from(prompt.content).slice(0, 160).join('');
  faux.setResponses([fauxAssistantMessage('离线回声 · ' + echo + (echo === prompt.content ? '' : '…'))]);
  return {
    model: faux.getModel(),
    stream: (model, context, options) => models.streamSimple(model, context, options),
  };
}
