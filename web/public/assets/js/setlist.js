import { addPiece, editSetlist, readPieceFiles, readSetlist, removePiece } from './storage.js';
import { validateFiles } from './viewer.js';

export class Setlist {
  constructor(dialog, publish) {
    this.dialog = dialog;
    this.publish = publish;
    this.list = dialog.querySelector('ol');
    this.form = dialog.querySelector('form');
    this.message = dialog.querySelector('[role="status"]');
    this.entries = [];
    dialog.querySelector('[data-close]').onclick = () => dialog.close();
    this.form.onsubmit = event => {
      event.preventDefault();
      this.run(async () => {
        const files = Array.from(this.form.elements.files.files);
        const stem = files[0]?.name.replace(/\.[^.]+$/, '');
        const title = this.form.elements.title.value.trim() ||
          (files.length > 1 ? stem?.split(/\s+[-–—]\s+/)[0] : stem);
        await validateFiles(files);
        const id = Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-');
        // Store independent bytes so the list never depends on a file-picker handle.
        const copies = await Promise.all(files.map(async file => ({
          name: file.name, type: file.type, bytes: await file.arrayBuffer(),
        })));
        this.entries = await addPiece({ id, title: title.slice(0, 120) }, copies);
        this.form.reset();
        this.message.textContent = `${title} hinzugefügt.`;
      });
    };
  }

  show() {
    this.dialog.showModal();
    return this.run(async () => { this.entries = await readSetlist(); });
  }

  update(canPlay) {
    if (this.canPlay === canPlay) return;
    this.canPlay = canPlay;
    for (const button of this.list.querySelectorAll('li > button:first-child')) button.disabled = this.busy || !canPlay;
  }

  async run(action) {
    if (this.busy) return;
    this.busy = true;
    this.message.textContent = '';
    this.render();
    try { await action(); }
    catch (error) { this.message.textContent = error.message || 'Die Stückliste konnte nicht gespeichert werden.'; }
    finally {
      this.busy = false;
      this.render();
    }
  }

  move(id, step) {
    return this.run(async () => {
      this.entries = await editSetlist(entries => {
        const from = entries.findIndex(entry => entry.id === id);
        const to = from + step;
        if (from >= 0 && to >= 0 && to < entries.length) [entries[from], entries[to]] = [entries[to], entries[from]];
        return entries;
      });
    });
  }

  render() {
    for (const control of this.form.elements) control.disabled = this.busy;
    this.list.replaceChildren(...this.entries.map(({ id, title }, index) => {
      const row = document.createElement('li');
      function button(text, label, action, disabled) {
        const control = document.createElement('button');
        control.type = 'button';
        control.textContent = text;
        control.setAttribute('aria-label', label);
        control.onclick = action;
        control.disabled = Boolean(disabled);
        row.append(control);
      }
      button(title, `Stück öffnen: ${title}`, () => this.run(async () => {
        if (!this.canPlay) return;
        const copies = await readPieceFiles(id);
        if (!copies) {
          this.entries = await readSetlist();
          throw new Error('Das Stück wurde aus der Liste entfernt.');
        }
        const files = copies.map(({ bytes, name, type }) => new File([bytes], name, { type }));
        if (await this.publish(files, title)) this.dialog.close();
        else this.message.textContent = 'Das Stück konnte nicht geöffnet werden.';
      }), this.busy || !this.canPlay);
      button('↑', `${title} nach oben`, () => this.move(id, -1), this.busy || index === 0);
      button('↓', `${title} nach unten`, () => this.move(id, 1), this.busy || index === this.entries.length - 1);
      button('×', `${title} aus der Liste entfernen`, () => this.run(async () => {
        this.entries = await removePiece(id);
      }), this.busy);
      return row;
    }));
  }
}
