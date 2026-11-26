import { describe, expect, it } from 'vitest';
import { repairFlowchart } from '../web/src/lib/mermaidRepair';

describe('repairFlowchart', () => {
  it('quotes node labels containing brackets and edge labels', () => {
    const src = 'flowchart TD\n    R1 -->|OK| NF{Filter<br/>filter.And[].Name ?}\n    NF --> GD[Get "dims"]';
    expect(repairFlowchart(src)).toBe('flowchart TD\n    R1 -->|"OK"| NF{"Filter<br/>filter.And[].Name ?"}\n    NF --> GD["Get #quot;dims#quot;"]');
  });

  it('keeps already quoted labels and shapes', () => {
    const src = 'graph LR\n  UI(["User"]) -->|"POST /a"| A["x"]';
    expect(repairFlowchart(src)).toBeNull();
  });

  it('ignores other diagram types', () => {
    expect(repairFlowchart('sequenceDiagram\n  A->>B: hi')).toBeNull();
  });
});
