import { expect, it } from 'vitest';
import { divergent, sourceClaims } from '../src/domain/sourceClaims';

it.each([
  ['Tasarımın ana kaynağı Canva.', 'Tasarımın ana kaynağı Figma.'],
  ['UI SSOT Canva ortamına taşındı', 'Tasarımın ana kaynağı Figma.'],
  ['UI SSOT Canva platformuna işlendi.', 'UI SSOT: Figma'],
  ["uygulamanın UI SSOT'si canva'ya işlendi", 'Tasarımın ana kaynağı Figma.'],
  ['Uygulamanın UI SSOT’si Canva’ya işlendi.', 'Design source of truth is Figma.'],
  ['UI SSOT’sini Canva’ya işledik.', 'UI SSOT: Figma'],
  ["Uygulamanın UI SSOT'si Canva'ya taşındı.", 'Tasarımın ana kaynağı Figma.'],
  ['UI tasarımının ana kaynağı Canva.', 'Ekip UI tasarım dosyalarını Figma üzerinde güncelliyor.'],
  ["UI tasarımlarımızın SSOT'sini Canva'ya taşıdık.", 'Design source of truth is Figma.'],
  ['Tasarımın ana kaynağı Canva, UI-123.', 'Tasarımın ana kaynağı Figma, UI-123.'],
  ['Mobil tasarım SSOT: Canva', 'Mobile design SSOT: Figma'],
  ['UI SSOT: Penpot', 'The UI SSOT is Sketch.'],
  ['Figma is the design source of truth.', 'Design source of truth: Canva'],
  ['Tasarımın ana kaynağı Canva (UI-123).', 'Tasarımın ana kaynağı Figma (UI-123).'],
  ['Deployment region: eastus', 'Deployment region is westus'],
  ['Release window 18:00', 'Release window 18:30'],
])('compares explicit cross-source facts %s and %s', (work, knowledge) => {
  expect(divergent(sourceClaims(work), sourceClaims(knowledge))).toBe(true);
});

it.each([
  ['Design source of truth is Canva.', 'Design source of truth is CANVA.'],
  ['Uygulamanın UI SSOT’si Canva’ya işlendi.', 'UI SSOT: Canva'],
  ['UI SSOT Canva platformuna işlendi.', 'UI SSOT: Canva'],
  ['Uygulamanın UI SSOT’si Canva’ya işlenecek.', 'UI SSOT: Figma'],
  ['Eskiden UI SSOT’si Canva’ya işlendi.', 'UI SSOT: Figma'],
  ['Uygulamanın UI ekranları Canva’ya işlendi.', 'UI SSOT: Figma'],
  ['Tasarımın ana kaynağı Canva.', 'Tasarımın ana kaynağı Canva. Figma ile karşılaştırdık.'],
  ['Mobile design SSOT: Figma', 'Web design SSOT: Canva'],
  ['The design source was Figma.', 'The design source is Canva.'],
  ['Figma and Canva were compared.', 'The design source is Canva.'],
  ['Production region: eu', 'Staging region: us'],
  ['Design source is Canva or Figma.', 'Design source is Penpot.'],
])('avoids conflating scopes or incidental mentions %s and %s', (a, b) => {
  expect(divergent(sourceClaims(a), sourceClaims(b))).toBe(false);
});
