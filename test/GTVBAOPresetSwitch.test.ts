import assert from "node:assert/strict";
import { Color, PerspectiveCamera } from "three";
import { uniform } from "three/tsl";
import { test } from "vitest";
import GTVBAONode from "../src/GTVBAONode.js";
import GTVBAODenoiseNode from "../src/GTVBAODenoiseNode.js";
import {
	applyGtvbaoPreset,
	type GTVBAOPresetName,
} from "../src/GTVBAOPresets.js";

// Minimal structural views of the internal resources the acceptance criteria
// observe; the public API only exposes the texture nodes.
type DisposeListenerTarget = {
	addEventListener(type: "dispose", listener: () => void): void;
};
type MipTexture = {
	image: { width: number; height: number };
} & DisposeListenerTarget;
type MipNode = { value: MipTexture };
type RenderTargetLike = {
	width: number;
	height: number;
	texture: MipTexture;
} & DisposeListenerTarget;
type AoInternals = {
	_aoRenderTarget: RenderTargetLike;
	_debugRenderTarget: RenderTargetLike;
	_depthPrefilter: {
		mipTextureNodes: MipNode[];
		_placeholders: MipTexture[];
		_textures: unknown[];
		_targets: unknown[];
	};
	_textureNode: { value: MipTexture };
	_upsampleEnabled: { value: number };
	_denoiseConsumers: Set<unknown>;
	_disposed: boolean;
};
type DenoiseInternals = {
	_denoiseRenderTarget: RenderTargetLike;
	_material: { version: number };
	_fragmentLinearDepthNode: unknown;
	_disposed: boolean;
	noiseNode: { value: MipTexture } | null;
};

const VIEW_WIDTH = 640;
const VIEW_HEIGHT = 360;

function createRig() {
	const camera = new PerspectiveCamera();
	const ao = new GTVBAONode(uniform(1) as never, null, camera);
	// Canonical wiring: the denoiser reads the AO's shared texture node and
	// uses the AO's depth-MIP level 0 as its linear-depth source. The
	// PassTextureNode points back at the AO node, so construction auto-registers
	// the denoiser as a size/lifecycle consumer.
	const denoise = new GTVBAODenoiseNode(
		ao.getTextureNode(),
		uniform(1) as never,
		null,
		camera,
		{ linearDepthSource: ao }
	);
	// Establish the drawing-buffer size the node would receive every frame.
	ao.setSize(VIEW_WIDTH, VIEW_HEIGHT);
	return { ao, denoise, camera };
}

const aoInternals = (ao: GTVBAONode): AoInternals => ao as unknown as AoInternals;
const denoiseInternals = (denoise: GTVBAODenoiseNode): DenoiseInternals =>
	denoise as unknown as DenoiseInternals;

const mipNodes = (ao: GTVBAONode): MipNode[] =>
	ao.getDepthMipNodes() as unknown as MipNode[];
const mipSizes = (ao: GTVBAONode): Array<[number, number]> =>
	mipNodes(ao).map((node) => [node.value.image.width, node.value.image.height]);
const aoTargetSize = (ao: GTVBAONode): [number, number] => [
	aoInternals(ao)._aoRenderTarget.width,
	aoInternals(ao)._aoRenderTarget.height,
];
const denoiseTargetSize = (denoise: GTVBAODenoiseNode): [number, number] => [
	denoiseInternals(denoise)._denoiseRenderTarget.width,
	denoiseInternals(denoise)._denoiseRenderTarget.height,
];

function createFakeBuilder() {
	return {
		getSharedContext: () => ({}),
		renderer: { logarithmicDepthBuffer: false },
	};
}

function createDenoiseFakeRenderer() {
	let renderTarget: unknown = null;
	return {
		autoClear: true,
		outputColorSpace: "",
		renderCount: 0,
		toneMapping: 0,
		toneMappingExposure: 1,
		getActiveCubeFace: () => 0,
		getActiveMipmapLevel: () => 0,
		getClearAlpha: () => 1,
		getClearColor: (target = new Color()) => target.set(0),
		getMRT: () => null,
		getPixelRatio: () => 1,
		getRenderObjectFunction: () => null,
		getRenderTarget: () => renderTarget,
		getScissorTest: () => false,
		render() {
			this.renderCount += 1;
		},
		setClearColor: () => {},
		setMRT: () => {},
		setPixelRatio: () => {},
		setRenderObjectFunction: () => {},
		setRenderTarget: (target: unknown) => {
			renderTarget = target;
		},
		setScissorTest: () => {},
	};
}

test("Balanced→High→No Temporal Low switches reconcile MIP chain, AO target, denoise target and upsample gate without a setSize", () => {
	const { ao, denoise } = createRig();
	const ai = aoInternals(ao);

	// Constructor defaults are full resolution with MIPs on; the initial
	// setSize laid out every consumer at 640x360.
	assert.deepEqual(aoTargetSize(ao), [VIEW_WIDTH, VIEW_HEIGHT]);
	assert.deepEqual(mipSizes(ao)[0], [VIEW_WIDTH, VIEW_HEIGHT]);
	assert.deepEqual(denoiseTargetSize(denoise), [VIEW_WIDTH, VIEW_HEIGHT],
		"the denoise target follows the AO texture when setSize runs");
	assert.equal(ai._upsampleEnabled.value, 0);
	assert.equal(ao.isDepthAwareUpsampleActive(), false);
	// Auto-registration through the texture node plus explicit registration in
	// applyGtvbaoPreset collapse to a single consumer entry.
	assert.equal(ai._denoiseConsumers.size, 1);

	const steps: Array<{
		name: GTVBAOPresetName;
		scale: number;
		ao: [number, number];
		chain: Array<[number, number]>;
		upsampleGate: number;
	}> = [
		{
			name: "Balanced",
			scale: 0.5,
			ao: [320, 180],
			chain: [[320, 180], [160, 90], [80, 45], [40, 23], [20, 12]],
			upsampleGate: 1,
		},
		{
			name: "High",
			scale: 1,
			ao: [640, 360],
			chain: [[640, 360], [320, 180], [160, 90], [80, 45], [40, 23]],
			upsampleGate: 0,
		},
		{
			name: "No Temporal Low",
			scale: 0.5,
			ao: [320, 180],
			chain: [[320, 180], [160, 90], [80, 45], [40, 23], [20, 12]],
			upsampleGate: 1,
		},
	];

	for (const step of steps) {
		const preset = applyGtvbaoPreset(ao, step.name, denoise);
		assert.equal(preset.resolutionScale, step.scale, `${step.name}: preset scale`);

		// The acceptance sequence asserts state immediately after the switch:
		// no setSize()/updateBefore() runs between applyGtvbaoPreset and here.
		assert.deepEqual(aoTargetSize(ao), step.ao, `${step.name}: AO render target size`);
		assert.deepEqual(mipSizes(ao), step.chain, `${step.name}: getDepthMipNodes() chain matches the AO size`);
		assert.deepEqual(denoiseTargetSize(denoise), step.ao,
			`${step.name}: denoise target size equals the AO texture size`);

		const aoTexture = ai._aoRenderTarget.texture;
		assert.equal(ao.getTextureNode().value, aoTexture, `${step.name}: shared texture node stays bound to the AO target`);
		assert.equal(aoTexture.image.width, step.ao[0]);
		assert.equal(aoTexture.image.height, step.ao[1]);

		mipNodes(ao).forEach((node, level) => {
			assert.equal(node.value.image.width, step.chain[level][0], `${step.name}: mip ${level} width`);
			assert.equal(node.value.image.height, step.chain[level][1], `${step.name}: mip ${level} height`);
		});

		assert.equal(ai._upsampleEnabled.value, step.upsampleGate, `${step.name}: upsample uniform gate`);
		assert.equal(ao.isDepthAwareUpsampleActive(), step.upsampleGate === 1, `${step.name}: upsample active state`);
	}

	ao.dispose();
});

test("direct resolutionScale and debugMode changes reconcile before the next setSize", () => {
	const { ao, denoise } = createRig();
	const ai = aoInternals(ao);
	const di = denoiseInternals(denoise);

	// GUI sliders and direct callers assign the property; the accessor must
	// reconcile synchronously using the last viewport size.
	ao.resolutionScale = 0.25;
	assert.deepEqual(aoTargetSize(ao), [160, 90]);
	assert.deepEqual(mipSizes(ao)[0], [160, 90]);
	assert.deepEqual(denoiseTargetSize(denoise), [160, 90]);
	assert.equal(ai._upsampleEnabled.value, 1);

	// Debug view swaps the active render target immediately, resizing it to the
	// current AO resolution and shrinking the inactive AO target to 1x1; the
	// denoiser keeps matching the active texture.
	ao.debugMode.value = 2;
	assert.equal(ao.getTextureNode().value, ai._debugRenderTarget.texture);
	assert.deepEqual([ai._debugRenderTarget.width, ai._debugRenderTarget.height], [160, 90]);
	assert.deepEqual([ai._aoRenderTarget.width, ai._aoRenderTarget.height], [1, 1]);
	assert.deepEqual(denoiseTargetSize(denoise), [160, 90]);
	assert.equal(di._denoiseRenderTarget.texture.image.width, 160);

	ao.debugMode.value = 0;
	assert.equal(ao.getTextureNode().value, ai._aoRenderTarget.texture);
	assert.deepEqual(aoTargetSize(ao), [160, 90]);
	assert.deepEqual([ai._debugRenderTarget.width, ai._debugRenderTarget.height], [1, 1]);
	assert.deepEqual(denoiseTargetSize(denoise), [160, 90]);

	ao.dispose();
});

test("turning useDepthMips off returns MIP nodes to 1x1 placeholders and releases the chain", () => {
	const { ao } = createRig();
	const ai = aoInternals(ao);
	const prefilter = ai._depthPrefilter;
	const mipNodes = ao.getDepthMipNodes() as MipNode[];

	const allocatedTextures = mipNodes.map((node) => node.value);
	const disposed = new Set<MipTexture>();
	for (const texture of allocatedTextures) {
		texture.addEventListener("dispose", () => {
			disposed.add(texture);
		});
	}
	assert.equal(prefilter._textures.length, 5, "the chain is allocated after setSize");

	ao.useDepthMips.value = false;

	assert.equal(mipNodes.length, 5);
	mipNodes.forEach((node, level) => {
		assert.equal(node.value.image.width, 1, `mip ${level} returns to placeholder width`);
		assert.equal(node.value.image.height, 1, `mip ${level} returns to placeholder height`);
		assert.equal(node.value, prefilter._placeholders[level], `mip ${level} node is rebound to its persistent placeholder`);
		assert.notEqual(node.value, allocatedTextures[level], `mip ${level} no longer references the released texture`);
	});
	assert.equal(disposed.size, 5, "every allocated MIP texture was disposed");
	for (const texture of allocatedTextures) assert.ok(disposed.has(texture));
	assert.equal(prefilter._textures.length, 0, "prefilter drops its texture list after release");
	assert.equal(prefilter._targets.length, 0);
	// Placeholders stay alive until the AO node itself is disposed.
	for (const placeholder of prefilter._placeholders) assert.ok(!disposed.has(placeholder));

	// Re-enabling reallocates the chain at the current AO size (640x360 at
	// scale 1 from the rig's setSize) instead of sticking to placeholders.
	ao.useDepthMips.value = true;
	assert.deepEqual(mipSizes(ao), [[640, 360], [320, 180], [160, 90], [80, 45], [40, 23]]);
	const reallocated = mipNodes.map((node) => node.value);
	assert.notEqual(reallocated[0], allocatedTextures[0]);
	assert.equal(prefilter._textures.length, 5);

	ao.dispose();
});

test("the denoise fragment rebinds its depth-MIP source synchronously when useDepthMips toggles", () => {
	const { ao, denoise } = createRig();
	const di = denoiseInternals(denoise);

	denoise.setup(createFakeBuilder() as never);
	const materialVersionAfterSetup = di._material.version;
	assert.equal(di._fragmentLinearDepthNode, ao.getDepthMipNodes()[0],
		"after setup the denoise samples MIP level 0");
	assert.deepEqual(denoiseTargetSize(denoise), [VIEW_WIDTH, VIEW_HEIGHT]);

	// The useDepthMips setter drives AO reconciliation, which syncs the
	// registered denoiser and rebuilds its fragment before the next frame.
	ao.useDepthMips.value = false;
	assert.equal(di._fragmentLinearDepthNode, null, "denoise falls back to full-resolution scene depth");
	assert.ok(di._material.version > materialVersionAfterSetup, "denoise material is rebuilt for the variant");
	assert.deepEqual(denoiseTargetSize(denoise), [VIEW_WIDTH, VIEW_HEIGHT],
		"the denoise target keeps the AO resolution while MIPs are off");

	ao.useDepthMips.value = true;
	assert.equal(di._fragmentLinearDepthNode, ao.getDepthMipNodes()[0], "denoise rebinds MIP level 0");
	assert.equal(di._material.version, materialVersionAfterSetup + 2,
		"the denoise material rebuilds once per MIP-variant toggle");
	assert.deepEqual(denoiseTargetSize(denoise), [VIEW_WIDTH, VIEW_HEIGHT]);

	// AO disposal releases the linked denoise (default noise + target).
	ao.dispose();
	assert.equal(di._disposed, true);
});

test("driving the denoise updateBefore after a preset switch still renders at the reconciled size", () => {
	const { ao, denoise } = createRig();
	applyGtvbaoPreset(ao, "Balanced", denoise);
	assert.deepEqual(denoiseTargetSize(denoise), [320, 180]);

	const renderer = createDenoiseFakeRenderer();
	(denoise as unknown as { updateBefore(frame: unknown): void }).updateBefore({ frameId: 3, renderer });

	assert.equal(renderer.renderCount, 1);
	assert.deepEqual(denoiseTargetSize(denoise), [320, 180], "updateBefore keeps the preset-derived size");

	// A further switch followed by another frame converges without stale sizes.
	applyGtvbaoPreset(ao, "High", denoise);
	(denoise as unknown as { updateBefore(frame: unknown): void }).updateBefore({ frameId: 4, renderer });
	assert.equal(renderer.renderCount, 2);
	assert.deepEqual(denoiseTargetSize(denoise), [640, 360]);

	ao.dispose();
});

test("AO disposal releases the denoise target, its generated default noise and every AO/MIP target", () => {
	const { ao, denoise } = createRig();
	applyGtvbaoPreset(ao, "No Temporal Low", denoise); // AO settles at 320x180

	// setup() lazily generates the denoise's default noise texture.
	denoise.setup(createFakeBuilder() as never);
	const noiseTexture = (denoise.noiseNode as unknown as { value: MipTexture } | null)?.value;
	assert.ok(noiseTexture !== null && noiseTexture !== undefined, "the default noise texture was generated");

	const ai = aoInternals(ao);
	const di = denoiseInternals(denoise);
	const events: string[] = [];
	const listen = (label: string, target: DisposeListenerTarget) =>
		target.addEventListener("dispose", () => events.push(label));

	listen("ao-target", ai._aoRenderTarget);
	listen("debug-target", ai._debugRenderTarget);
	listen("denoise-target", di._denoiseRenderTarget);
	noiseTexture.addEventListener("dispose", () => events.push("default-noise"));
	ao.getDepthMipNodes().forEach((node, level) => {
		node.value.addEventListener("dispose", () => events.push(`mip-${level}`));
	});

	assert.equal(ai._denoiseConsumers.size, 1);
	ao.dispose();

	assert.equal(ai._disposed, true);
	assert.equal(di._disposed, true, "disposing the AO node disposes the linked denoise node");
	assert.equal(ai._denoiseConsumers.size, 0, "the denoise unregisters during AO disposal");

	for (const label of [
		"ao-target",
		"debug-target",
		"denoise-target",
		"default-noise",
		"mip-0",
		"mip-1",
		"mip-2",
		"mip-3",
		"mip-4",
	]) {
		assert.ok(events.includes(label), `expected a dispose event for ${label}; received: ${events.join(", ")}`);
	}
	assert.equal(events.filter((event) => event.startsWith("mip-")).length, 5, "all five MIP textures are released");

	// Both dispose paths are idempotent: no second release events.
	const eventsAfterFirstDispose = events.length;
	ao.dispose();
	denoise.dispose();
	assert.equal(events.length, eventsAfterFirstDispose);
});

test("registerDenoiseNode syncs an external consumer and unregistration detaches its lifecycle", () => {
	const ao = new GTVBAONode(uniform(1) as never, null, new PerspectiveCamera());
	const calls: Array<[number, number]> = [];
	const externalConsumer = {
		setSize(width: number, height: number) {
			calls.push([width, height]);
		},
	};

	const unsubscribe = ao.registerDenoiseNode(externalConsumer as unknown as GTVBAODenoiseNode);
	// Registration performs an immediate sync against the current (1x1) binding.
	assert.deepEqual(calls.at(-1), [1, 1]);

	ao.setSize(200, 100);
	assert.deepEqual(calls.at(-1), [200, 100]);

	ao.resolutionScale = 0.5;
	assert.deepEqual(calls.at(-1), [100, 50]);

	unsubscribe();
	ao.setSize(200, 100);
	const callsAfterUnsubscribe = calls.length;
	ao.resolutionScale = 1;
	assert.equal(calls.length, callsAfterUnsubscribe, "an unregistered consumer no longer receives syncs");

	// A consumer without a dispose() method is still safe to release with the AO.
	ao.dispose();
});

test("a detached denoise keeps its own lifecycle when the AO node is disposed first", () => {
	const ao = new GTVBAONode(uniform(1) as never, null, new PerspectiveCamera());
	const denoise = new GTVBAODenoiseNode(
		{
			value: { image: { width: 1, height: 1 }, dispose() {} },
			sample: () => uniform(1) as never,
		} as never,
		uniform(1) as never,
		null,
		new PerspectiveCamera()
	);
	const di = denoiseInternals(denoise);
	let denoiseTargetDisposed = false;
	di._denoiseRenderTarget.addEventListener("dispose", () => {
		denoiseTargetDisposed = true;
	});

	// This denoise is wired to a synthetic texture node with no AO owner and
	// no linearDepthSource, so it is not registered with the AO.
	assert.equal(aoInternals(ao)._denoiseConsumers.size, 0);
	ao.dispose();
	assert.equal(denoiseTargetDisposed, false, "the independent denoise is not torn down by AO disposal");

	denoise.dispose();
	assert.equal(denoiseTargetDisposed, true);
	// Repeated disposal is a no-op.
	denoise.dispose();
});
