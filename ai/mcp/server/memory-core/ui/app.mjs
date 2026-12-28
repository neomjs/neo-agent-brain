import Neo      from '../../../../../node_modules/neo.mjs/src/Neo.mjs';
import Viewport from './Viewport.mjs';

/**
 * @summary Boots the standalone zero-build Neo.mjs Memory Core Timeline & Search Explorer.
 * @returns {Neo.controller.Application}
 */
export const onStart = () => Neo.app({
    mainView: Viewport,
    name    : 'MemoryCoreExplorer'
});
