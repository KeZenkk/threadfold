// 改编自 lioensky/VCPChat 及其贡献者的 modules/renderer/domBuilder.js：
// https://github.com/lioensky/VCPChat/blob/0f2b17ca3f55477ca3a1b3a6a3edcd3c44e66d29/modules/renderer/domBuilder.js
// 原作及本改编沿用 CC BY-NC-SA 4.0：https://creativecommons.org/licenses/by-nc-sa/4.0/
// Threadfold：只读行不含头像、时间或群聊资料；保留默认角色名，用独立节点显示状态。

const failureLabels = new Map(Object.entries({
    OUTPUT_LIMIT: '服务端输出已达上限，回复被截断',
    CONTEXT_LIMIT: '上下文不足，请缩短输入或调整模型参数',
    HTTP_401: '认证失败，请检查密钥',
    HTTP_403: '服务拒绝访问，请检查权限',
    HTTP_404: '未找到接口或模型，请检查配置',
    HTTP_429: '请求受限，请稍后重试或检查额度',
    HTTP_5XX: '模型服务出错，请稍后重试',
    GATEWAY_ERROR: '中转服务未完成回复',
    INVALID_STREAM: '响应格式不符，请检查接口',
    INCOMPLETE: '回复不完整，请重试',
    FORBIDDEN: '授权已失效，请重新授权',
    TIMEOUT: '等待响应超时，请重试',
    PROMPT_TIMEOUT: '读取角色资料超时',
    PROMPT_UNAVAILABLE: '角色资料不可用，请检查配置',
}));

const stateLabels = {
    cancelled: '已停止',
    failed: '未能完成回复',
    interrupted: '上次运行中断',
    starting: '准备回复中',
    running: '回复中',
    saving: '保存中',
    unsaved: '未保存'
};

export function createMessageSkeleton(document, row) {
    const messageItem = document.createElement('div');
    messageItem.classList.add('message-item', row.role, 'threadfold-message');

    const contentDiv = document.createElement('div');
    contentDiv.classList.add('md-content');

    const nameTimeDiv = document.createElement('div');
    nameTimeDiv.classList.add('name-time-block');

    const senderNameDiv = document.createElement('div');
    senderNameDiv.classList.add('sender-name');
    senderNameDiv.textContent = row.role === 'user' ? '你' : 'AI';
    nameTimeDiv.appendChild(senderNameDiv);

    const stateSpan = document.createElement('span');
    stateSpan.classList.add('message-state');
    nameTimeDiv.appendChild(stateSpan);

    const detailsAndBubbleWrapper = document.createElement('div');
    detailsAndBubbleWrapper.classList.add('details-and-bubble-wrapper');
    detailsAndBubbleWrapper.appendChild(nameTimeDiv);
    detailsAndBubbleWrapper.appendChild(contentDiv);
    const avatar = document.createElement('span');
    avatar.className = 'chat-avatar vcp-ui-icon';
    avatar.ariaHidden = 'true';
    avatar.textContent = row.role === 'user' ? 'person' : 'chat';
    messageItem.append(avatar, detailsAndBubbleWrapper);

    return { messageItem, contentDiv };
}

export function sameRowImages(left, right) {
    const a = left?.length ? left : null;
    const b = right?.length ? right : null;
    if (!a && !b) return true;
    if (!a || !b || a.length !== b.length) return false;
    return a.every((img, i) => img.name === b[i].name && img.mimeType === b[i].mimeType && img.data === b[i].data);
}

export function setMessageImages(messageItem, images) {
    let gallery = messageItem.querySelector('.message-attachments');
    if (!images?.length) {
        if (gallery) {
            for (const url of gallery._blobUrls ?? []) URL.revokeObjectURL(url);
            gallery.remove();
        }
        return;
    }
    const doc = messageItem.ownerDocument;
    if (!gallery) {
        gallery = doc.createElement('div');
        gallery.className = 'message-attachments';
        const body = messageItem.querySelector('.md-content');
        body.prepend(gallery);
    } else {
        for (const url of gallery._blobUrls ?? []) URL.revokeObjectURL(url);
        gallery.replaceChildren();
    }
    const urls = [];
    for (const img of images) {
        try {
            const bytes = Uint8Array.fromBase64(img.data);
            const url = URL.createObjectURL(new Blob([bytes], { type: img.mimeType }));
            urls.push(url);
            const btn = doc.createElement('button');
            btn.type = 'button';
            btn.className = 'message-image-thumb';
            btn.title = btn.ariaLabel = `查看图片 · ${img.name}`;
            const pic = doc.createElement('img');
            pic.src = url;
            pic.alt = img.name;
            pic.loading = 'lazy';
            btn.append(pic);
            gallery.append(btn);
        } catch { /* Ignore malformed history image entry. */ }
    }
    gallery._blobUrls = urls;
}

export function disposeMessageMedia(messageItem) {
    const gallery = messageItem?.querySelector?.('.message-attachments');
    if (gallery?._blobUrls) {
        for (const url of gallery._blobUrls) URL.revokeObjectURL(url);
        gallery._blobUrls = [];
    }
}

export function setMessageState(messageItem, row, previous) {
    // 活动独立于 Markdown 正文和聊天模式会隐藏的名字栏。
    if (row.activity || previous?.activity) {
        const body = messageItem.querySelector('.md-content');
        let status = previous?.activity && body.previousElementSibling;
        if (row.activity) {
            if (!status) {
                status = messageItem.ownerDocument.createElement('small');
                status.className = 'message-activity';
                status.setAttribute('role', 'status');
                body.before(status);
            }
            if (previous?.activity !== row.activity) status.textContent = row.activity;
        } else status.remove();
        const hidden = !!row.activity && !row.text && !row.images?.length;
        if (body.hidden !== hidden) body.hidden = hidden;
    }
    if (previous?.state === row.state && previous.failure === row.failure) return;
    const hint = row.state === 'failed' ? failureLabels.get(row.failure) : undefined;
    messageItem.dataset.state = row.state;
    // pending 由活动回答显示进度；切到 completed 时清除旧说明，不改正文。
    messageItem.querySelector('.message-state').textContent = row.role === 'assistant' && row.state === 'failed'
        ? '回复未完成 · 已保留收到的内容' : hint ?? stateLabels[row.state] ?? '';
}
