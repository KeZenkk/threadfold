export async function execute(name, args, signal) {
  if (signal?.aborted) {
    throw signal.reason ?? new Error('Aborted');
  }
  if (name !== 'demo_reverse') {
    throw new Error(`Unknown tool: ${name}`);
  }
  const text = args?.text;
  if (typeof text !== 'string') {
    throw new TypeError('args.text must be a string');
  }
  return Array.from(text).reverse().join('');
}
