import { ZONE_GRID_HEADER } from '@agor/core/utils/zone-layout';
import { cleanup, render, screen } from '@testing-library/react';
import { App as AntApp } from 'antd';
import type { ReactNode } from 'react';
import ReactFlow, { type Node, ReactFlowProvider } from 'reactflow';
import 'reactflow/dist/style.css';
import { afterEach, expect, it, vi } from 'vitest';
import { ConnectionProvider } from '../../../contexts/ConnectionContext';
import { ZoneNode } from './BoardObjectNodes';
import { DEFAULT_BOARD_OBJECT_Z_INDEX, selectedZIndex } from './zOrder';

afterEach(cleanup);

const CONNECTED = {
  connected: true,
  connecting: false,
  outOfSync: false,
  capturedSha: null,
  currentSha: null,
  authGeneration: 1,
};

// Stand-in for any higher-layer board object (markdown, app, artifact).
function CoverNode() {
  return <div data-testid="cover" style={{ width: 600, height: 400 }} />;
}

const nodeTypes = { zone: ZoneNode, markdown: CoverNode };

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <ConnectionProvider value={CONNECTED}>
      <AntApp>
        <ReactFlowProvider>{children}</ReactFlowProvider>
      </AntApp>
    </ConnectionProvider>
  );
}

it('paints the selected zone toolbar above a markdown object that covers it', async () => {
  const nodes: Node[] = [
    {
      id: 'zone-1',
      type: 'zone',
      position: { x: 100, y: 200 },
      selected: true,
      zIndex: selectedZIndex(DEFAULT_BOARD_OBJECT_Z_INDEX.zone, true),
      style: { width: 400, height: 300 },
      data: {
        objectId: 'zone-1',
        label: 'My Zone',
        width: 400,
        height: 300,
        x: 100,
        y: 200,
        zIndex: DEFAULT_BOARD_OBJECT_Z_INDEX.zone,
        onReorder: vi.fn(),
      },
    },
    {
      // Covers the band above the zone where its toolbar sits.
      id: 'md-1',
      type: 'markdown',
      position: { x: 0, y: 0 },
      zIndex: DEFAULT_BOARD_OBJECT_Z_INDEX.markdown,
      data: {},
    },
  ];
  render(
    <div style={{ width: 900, height: 800 }}>
      <ReactFlow
        nodes={nodes}
        nodeTypes={nodeTypes}
        defaultViewport={{ x: 0, y: 0, zoom: 1 }}
        elevateNodesOnSelect={false}
      />
    </div>,
    { wrapper: Wrapper }
  );

  const toolbar = await screen.findByRole('toolbar', { name: 'Zone actions' });
  const cover = await screen.findByTestId('cover');
  const rect = toolbar.getBoundingClientRect();
  const coverRect = cover.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  // The toolbar sits inside the cover's box, so only stacking decides who wins.
  expect(x).toBeGreaterThan(coverRect.left);
  expect(x).toBeLessThan(coverRect.right);
  expect(y).toBeGreaterThan(coverRect.top);
  expect(y).toBeLessThan(coverRect.bottom);

  const hit = document.elementFromPoint(x, y);
  expect(hit && toolbar.contains(hit)).toBe(true);
});

for (const layout of ['row', 'column', 'grid', 'free']) {
  for (const status of [undefined, 'In progress']) {
    it(`keeps the ${layout} title ${status ? 'with status' : 'without status'} above the card band when zoomed out`, async () => {
      const zoom = 0.25;
      render(
        <div style={{ width: 900, height: 800 }}>
          <ReactFlow
            nodes={[
              {
                id: 'zone-title',
                type: 'zone',
                position: { x: 0, y: 0 },
                style: { width: 600, height: 400 },
                data: {
                  objectId: 'zone-title',
                  label: 'Zone title',
                  status,
                  layout,
                  width: 600,
                  height: 400,
                  x: 0,
                  y: 0,
                },
              },
            ]}
            nodeTypes={nodeTypes}
            minZoom={0.1}
            defaultViewport={{ x: 0, y: 0, zoom }}
          />
        </div>,
        { wrapper: Wrapper }
      );
      const label = await screen.findByRole('heading', { name: 'Zone title' });
      const zone = label.closest('.react-flow__node');
      expect(zone).not.toBeNull();
      const cardTop = zone!.getBoundingClientRect().top + ZONE_GRID_HEADER * zoom;
      const labelRect = label.getBoundingClientRect();
      expect(labelRect.height).toBeGreaterThan(0);
      expect(labelRect.bottom).toBeLessThan(cardTop);
      if (status) {
        const statusRect = screen.getByText(status).getBoundingClientRect();
        expect(statusRect.top).toBeGreaterThan(labelRect.bottom);
        expect(statusRect.bottom).toBeLessThan(cardTop);
      }
    });
  }
}
