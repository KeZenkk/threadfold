import { topicFlows } from './topic-flow.mjs';
export function desktopFlow(clock = {}) {
  let flows,
    closed = false;
  function attach(router) {
    if (closed || flows || typeof router?.deliver !== 'function' || typeof router?.watchFlow !== 'function')
      throw Error('FLOW_UNAVAILABLE');
    flows = topicFlows(router, clock);
  }
  function flowForTopic({ ownerType, ownerId, topicId }) {
    if (ownerType !== 'agent') return undefined;
    const t = Object.freeze({ ownerType, ownerId, topicId });
    return Object.freeze({
      packForRun: (id) => flows?.pack(t, id),
      joinQueued: (id) => flows?.joinQueued(t, id),
      settle: (id, phase, failure) => flows?.settle(t, id, phase, failure),
      beforeSend: ({ message, item, replayed, delivery, runId }) =>
        message?.role === 'user' &&
        !replayed &&
        !delivery &&
        !item?.delivery &&
        !!item?.requestId &&
        !!runId &&
        (flows?.admitted(t, runId) ?? false),
      admitted: (id) => flows?.admitted(t, id) ?? false,
      stop: () => flows?.stop(t),
    });
  }
  function control(topic, action) {
    if (!flows) throw Error('FLOW_UNAVAILABLE');
    if (topic?.ownerType !== 'agent') throw Error('INVALID_TOPIC');
    const t = Object.freeze({ ownerType: topic.ownerType, ownerId: topic.ownerId, topicId: topic.topicId });
    if (action === 'inspect') return flows.inspect(t);
    if (action === 'arm') flows.arm(t);
    else if (action === 'auto') flows.auto(t);
    else if (action === 'pause' || action === 'resume') flows[action](t);
    else if (action === 'stop') flows.stop(t);
    else if (action !== 'state') throw Error('INVALID_FLOW_ACTION');
    return flows.state(t);
  }
  return {
    attach,
    control,
    flowForTopic,
    refresh: () => flows?.refresh(),
    close() {
      closed = true;
      flows?.close();
      flows = undefined;
    },
  };
}
