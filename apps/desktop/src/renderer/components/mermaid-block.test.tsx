// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn()
}));

vi.mock('mermaid', () => ({ default: mermaidMock }));
vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));

import { MermaidBlock } from './mermaid-block';

const svgFor = (label: string) => `<svg role="img" aria-label="${label}"><text>${label}</text></svg>`;

describe('MermaidBlock — rendering bugs [plan-mermaid/render]', () => {
  beforeEach(() => {
    mermaidMock.initialize.mockReset();
    mermaidMock.render.mockReset();
  });

  afterEach(() => {
    cleanup();
    document.body.innerHTML = '';
  });

  it('renders every diagram when several blocks mount together', async () => {
    mermaidMock.render.mockImplementation(async (_id: string, code: string) => ({
      svg: svgFor(code.includes('Alice') ? 'diagram-alice' : 'diagram-bob')
    }));

    render(
      <>
        <MermaidBlock code={'sequenceDiagram\n  Alice->>John: multi-one'} />
        <MermaidBlock code={'sequenceDiagram\n  Bob->>John: multi-two'} />
      </>
    );

    expect(await screen.findByRole('img', { name: 'diagram-alice' }, { timeout: 4000 })).toBeTruthy();
    expect(await screen.findByRole('img', { name: 'diagram-bob' }, { timeout: 4000 })).toBeTruthy();
  });

  it("does not delete another in-flight render's temp node from <body>", async () => {
    // Simulate mermaid's queue: when diagram A finishes, diagram B's temp container
    // (`div#d<id>` holding an <svg>) is already attached to <body>.
    const siblingTemp = document.createElement('div');
    siblingTemp.id = 'dmermaid-queued-sibling';
    siblingTemp.appendChild(document.createElementNS('http://www.w3.org/2000/svg', 'svg'));

    mermaidMock.render.mockImplementation(async () => {
      document.body.appendChild(siblingTemp);
      return { svg: svgFor('diagram-sibling-safe') };
    });

    render(<MermaidBlock code={'flowchart TD\n  A --> B  %% sibling-safe'} />);

    await screen.findByRole('img', { name: 'diagram-sibling-safe' }, { timeout: 4000 });
    expect(document.body.contains(siblingTemp)).toBe(true);
  });

  it('renders an erDiagram whose cardinality braces are unbalanced (valid syntax)', async () => {
    mermaidMock.render.mockResolvedValue({ svg: svgFor('diagram-er') });
    const er = 'erDiagram\n  CUSTOMER ||--o{ ORDER : places\n  ORDER ||--|{ LINE_ITEM : contains';

    render(<MermaidBlock code={er} />);

    expect(await screen.findByRole('img', { name: 'diagram-er' }, { timeout: 4000 })).toBeTruthy();
    expect(mermaidMock.render).toHaveBeenCalledWith(expect.any(String), er);
  });

  it('shows the error (not an endless spinner) for a final, syntactically invalid diagram', async () => {
    mermaidMock.render.mockRejectedValue(new Error('Parse error on line 2: unexpected token'));

    render(<MermaidBlock code={'flowchart TD\n  A --> --> final-invalid'} isStreaming={false} />);

    expect(await screen.findByText(/Parse error on line 2/, undefined, { timeout: 4000 })).toBeTruthy();
    expect(screen.queryByText('Creating diagram...')).toBeNull();
    expect(screen.getByText('Show diagram code')).toBeTruthy();
  });

  it('asks mermaid to clean up its own failed-render artifacts', async () => {
    mermaidMock.render.mockResolvedValue({ svg: svgFor('diagram-config') });

    render(<MermaidBlock code={'flowchart TD\n  A --> B  %% config-check'} />);

    await screen.findByRole('img', { name: 'diagram-config' }, { timeout: 4000 });
    expect(mermaidMock.initialize).toHaveBeenCalledWith(expect.objectContaining({ suppressErrorRendering: true }));
  });
});
