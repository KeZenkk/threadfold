export function mountImages(api, picker, area, notice) {
  const doc = area.ownerDocument;
  async function release(handle) {
    try {
      if (!(await api.revoke(handle))?.error) return true;
    } catch { /* report below */ }
    notice.textContent = '撤权失败，请重新加载窗口';
    return false;
  }
  picker.onclick = async () => {
    picker.disabled = true;
    notice.textContent = '';
    let grant;
    try {
      if (area.childElementCount >= 8) {
        notice.textContent = '最多预览 8 张图片';
        return;
      }
      grant = await api.pickImage();
      if (!grant) return;
      if (!grant.handle) throw Error();
      const { dataUrl } = await api.read(grant.handle);
      if (!/^data:image\/(png|jpeg);base64,/.test(dataUrl)) throw Error();
      const card = doc.createElement('div');
      const img = doc.createElement('img');
      img.alt = img.title = grant.name;
      img.src = dataUrl;
      await img.decode();
      card.append(img);
      function action(label, run) {
        const btn = doc.createElement('button');
        btn.type = 'button';
        btn.textContent = label;
        btn.setAttribute('aria-label', label + ' ' + grant.name);
        btn.onclick = run;
        card.append(btn);
      }
      action('前移', () => card.previousElementSibling?.before(card));
      action('后移', () => card.nextElementSibling?.after(card));
      action('移除', async () => {
        if (await release(grant.handle)) card.remove();
      });
      area.append(card);
    } catch {
      notice.textContent = '无法预览，请选择不超过 4 MiB 的 PNG 或 JPEG';
      if (grant?.handle) await release(grant.handle);
    } finally {
      picker.disabled = false;
    }
  };
}

if (typeof window !== 'undefined' && window.foldPreview) {
  const bar = document.getElementById('localPreview');
  mountImages(window.foldPreview, bar.querySelector('button'), document.getElementById('attachmentPreviewArea'), bar.querySelector('output'));
  bar.hidden = false;
}
