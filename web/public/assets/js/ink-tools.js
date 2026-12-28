const pens = {
  colors: { red: '#b01d37', blue: '#175ac5', black: '#192127', green: '#087953', purple: '#803db6', orange: '#df630c' },
  widths: [0.0025, 0.0045, 0.008],
};
const marker = {
  colors: { yellow: '#ffdc00', green: '#78e931', orange: '#ff9125', pink: '#ff5ea1', blue: '#37c5ff', purple: '#ba7dff' },
  widths: [0.02, 0.035, 0.055],
};
const colorLabels = {
  red: 'Rot', blue: 'Blau', black: 'Schwarz', green: 'Grün',
  purple: 'Violett', orange: 'Orange', yellow: 'Gelb', pink: 'Rosa',
};
const weights = ['Dünn', 'Mittel', 'Dick'];

// Each pen is a shortcut to its own editable color and width.
export function setupInkTools(ink) {
  const tools = {
    pen1: { color: 'red', width: 1 },
    pen2: { color: 'blue', width: 1 },
    pen3: { color: 'black', width: 0 },
    marker: { color: 'yellow', width: 1 },
  };
  const key = 'tuttipad-pens';
  const buttons = document.querySelectorAll('#ink-actions [data-tool]');
  const style = document.getElementById('ink-style');
  const palette = name => name === 'marker' ? marker : pens;
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? localStorage.getItem('probe-stifte'));
    for (const [name, tool] of Object.entries(tools)) {
      const value = saved?.[name];
      // Earlier versions stored the German label as the color ID.
      const color = Object.keys(palette(name).colors).find(id => id === value?.color || colorLabels[id] === value?.color);
      if (color && [0, 1, 2].includes(value.width)) {
        tool.color = color;
        tool.width = value.width;
      }
    }
  } catch { /* Use the defaults if local storage is unavailable. */ }

  function choices(id, labels, select) {
    const group = document.getElementById(id);
    for (const [i, label] of labels.entries()) {
      const button = document.createElement('button');
      button.type = 'button';
      button.title = label;
      button.setAttribute('aria-label', label);
      button.onclick = () => {
        select(i);
        update();
        try { localStorage.setItem(key, JSON.stringify(tools)); } catch { /* Keep this session's settings. */ }
      };
      group.append(button);
    }
    return [...group.children];
  }

  let selected = 'pen1';
  const colors = choices('ink-colors', Object.keys(pens.colors).map(id => colorLabels[id]), i => {
    tools[selected].color = Object.keys(palette(selected).colors)[i];
  });
  const widths = choices('ink-widths', weights, i => { tools[selected].width = i; });

  function update() {
    for (const button of buttons) {
      const name = button.dataset.tool;
      button.setAttribute('aria-pressed', String(selected === name));
      const preset = tools[name];
      if (preset) {
        button.style.setProperty('--color', palette(name).colors[preset.color]);
        button.title = [button.getAttribute('aria-label'), colorLabels[preset.color], weights[preset.width]].join(' · ');
        button.setAttribute('aria-description', colorLabels[preset.color] + ', ' + weights[preset.width]);
      }
    }
    const tool = tools[selected];
    style.disabled = !tool;
    ink.setTool(tool ? {
      color: palette(selected).colors[tool.color], width: palette(selected).widths[tool.width], marker: selected === 'marker',
    } : null);
    if (!tool) return;
    Object.entries(palette(selected).colors).forEach(([name, value], i) => {
      colors[i].title = colorLabels[name];
      colors[i].setAttribute('aria-label', colorLabels[name]);
      colors[i].setAttribute('aria-pressed', String(name === tool.color));
      colors[i].style.setProperty('--color', value);
    });
    widths.forEach((button, i) => {
      button.setAttribute('aria-pressed', String(tool.width === i));
      button.style.setProperty('--weight', (selected === 'marker' ? [4, 8, 13] : [1.5, 3, 5])[i] + 'px');
    });
  }

  for (const button of buttons) {
    button.onclick = () => {
      document.getElementById('ink-options').hidePopover?.();
      selected = button.dataset.tool;
      update();
    };
  }
  update();
}
