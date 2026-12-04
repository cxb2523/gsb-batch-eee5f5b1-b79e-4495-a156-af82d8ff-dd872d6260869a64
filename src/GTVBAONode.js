import {
	NodeMaterial,
	NodeUpdateType,
	QuadMesh,
	RedFormat,
	RendererUtils,
	RGBAFormat,
	Vector2
} from 'three/webgpu';
import { passTexture, reference, uniform } from 'three/tsl';
import { getGtvbaoContextSignature } from './GTVBAOContextSignature.js';
import {
	GTVBAO_VARIANT_LIMITS,
	getGtvbaoDebugVariantKey,
	isGtvbaoDebugEnabled
} from './GTVBAODebugModes.js';
import GTVBAODepthPrefilter from './GTVBAODepthPrefilter.js';
import { createGtvbaoFragmentNode, getGtvbaoFragmentVariantKey, isAoIntensityFastPath, isExpFactorFastPath } from './GTVBAOFragmentNode.js';
import { GTVBAONodeBase } from './GTVBAONodeBase.js';
import { GTVBAO_PASS_NAMES } from './GTVBAOPassNames.js';
import { createGtvbaoRenderTarget } from './GTVBAORenderTarget.js';
import { GTVBAO_SECTOR_MEASURE_OPTIONS, normalizeGtvbaoSectorMeasure } from './GTVBAOSectorMeasure.js';
import { createGtvbaoDepthAwareAo, createGtvbaoDepthAwareAoFromBuffers, setGtvbaoUpsampleJitterPhase } from './GTVBAOUpsample.js';
import { createGtvbaoVariantValue as createVariantValue, normalizeGtvbaoBool as normalizeBool, normalizeGtvbaoInt as normalizeInt, normalizeGtvbaoNumber as normalizeNumber } from './GTVBAOVariantValue.js';
const _quadMesh = /*@__PURE__*/ new QuadMesh();
const _size = /*@__PURE__*/ new Vector2();
const _temporalRotations = [ 60, 300, 180, 240, 120, 0 ];
const _spatialOffsets = [ 0, 0.5, 0.25, 0.75 ];
const MATERIAL_CACHE_LIMIT = 8;
let _rendererState;
class GTVBAONode extends GTVBAONodeBase {
	static get type() {
		return 'GTVBAONode';
	}
	constructor( depthNode, normalNode, camera, options = {} ) {
		super( 'vec4' );
		this.depthNode = depthNode;
		this.normalNode = normalNode;
		this.normalEncoding = options.normalEncoding ?? 'view';
		this.updateBeforeType = NodeUpdateType.FRAME;
		this.sliceCount = createVariantValue( this, options.sliceCount ?? 2, normalizeInt( GTVBAO_VARIANT_LIMITS.sliceCount ) );
		this.stepCount = createVariantValue( this, options.stepCount ?? 8, normalizeInt( GTVBAO_VARIANT_LIMITS.stepCount ) );
		this.radius = uniform( options.radius ?? 3, 'float' );
		this.thickness = uniform( options.thickness ?? 0.12, 'float' );
		this._aoIntensityNode = uniform( options.aoIntensity ?? 1, 'float' );
		this.aoIntensity = createVariantValue( this, options.aoIntensity ?? 1, normalizeNumber( 1 ), { mirrorNode: this._aoIntensityNode, shouldRebuild: ( previousValue, nextValue ) => isAoIntensityFastPath( previousValue ) !== isAoIntensityFastPath( nextValue ) } );
		this._expFactorNode = uniform( options.expFactor ?? 2, 'float' );
		this.expFactor = createVariantValue( this, options.expFactor ?? 2, normalizeNumber( 2 ), { mirrorNode: this._expFactorNode, shouldRebuild: ( previousValue, nextValue ) => isExpFactorFastPath( previousValue ) !== isExpFactorFastPath( nextValue ) } );
		this.useScreenSpaceSampling = createVariantValue( this, options.useScreenSpaceSampling ?? true, normalizeBool );
		this.useLinearThickness = createVariantValue( this, options.useLinearThickness ?? true, normalizeBool );
		this.linearThicknessScale = uniform( options.linearThicknessScale ?? 100, 'float' );
		this.maxThickness = uniform( options.maxThickness ?? 0.35, 'float' );
		this.sectorMeasure = createVariantValue( this, options.sectorMeasure ?? GTVBAO_SECTOR_MEASURE_OPTIONS.Cosine, normalizeGtvbaoSectorMeasure );
		this.usePerspectiveCorrectSlice = createVariantValue( this, options.usePerspectiveCorrectSlice ?? true, normalizeBool );
		this.useDepthMips = createVariantValue( this, options.useDepthMips ?? true, normalizeBool );
		this.debugMode = createVariantValue(
			this,
			options.debugMode ?? 0,
			normalizeInt( GTVBAO_VARIANT_LIMITS.debugMode ),
			{
				shouldRebuild: ( previousValue, nextValue ) => getGtvbaoDebugVariantKey( previousValue ) !== getGtvbaoDebugVariantKey( nextValue ),
				shouldNotify: ( previousValue, nextValue ) => isGtvbaoDebugEnabled( previousValue ) !== isGtvbaoDebugEnabled( nextValue ) || getGtvbaoDebugVariantKey( previousValue ) !== getGtvbaoDebugVariantKey( nextValue )
			}
		);
		this.useTemporalFiltering = options.useTemporalFiltering ?? true;
		this._resolutionScale = options.resolutionScale ?? 1;
		// Consumers built through createDepthAwareAo upsample the reduced-resolution
		// AO by depth; the uniform gates it per frame, since it needs the linear-depth
		// MIPs and does nothing useful at full resolution.
		this.useDepthAwareUpsample = options.useDepthAwareUpsample ?? true;
		// Width in AO texels of per-pixel, per-frame jitter of the depth-aware
		// upsample footprint. Active only with useTemporalFiltering and while the
		// depth-aware upsample is active. Lets a temporal resolve (TRAA) integrate
		// neighboring AO texels, removing most coarse flicker at resolutionScale
		// 0.5 and below at the cost of slightly softer AO. Around 2 is reasonable;
		// 0 disables.
		this.upsampleJitter = options.upsampleJitter ?? 0;
		this._upsampleEnabled = uniform( 0 );
		this._upsampleJitter = uniform( 0 );
		this._upsampleJitterPhase = uniform( new Vector2() );
		this._onVariantChange = null;
		this._variantBatchDepth = 0;
		this._batchedVariantNotify = false;
		this._batchedVariantRebuild = false;
		this._resolution = uniform( new Vector2() );
		this._halfProjScale = uniform( 1 );
		this._temporalDirection = uniform( 0 );
		this._temporalOffset = uniform( 0 );
		this._cameraProjectionMatrixInverse = uniform( camera.projectionMatrixInverse );
		this._cameraNear = reference( 'near', 'float', camera );
		this._cameraFar = reference( 'far', 'float', camera );
		this._camera = camera;
		this._isOrthographicCamera = camera.isOrthographicCamera === true;
		this._depthPrefilter = new GTVBAODepthPrefilter( this.depthNode, this._cameraNear, this._cameraFar, this.maxThickness, this._isOrthographicCamera );
		this._aoRenderTarget = createGtvbaoRenderTarget( GTVBAO_PASS_NAMES.ao, RedFormat );
		this._debugRenderTarget = createGtvbaoRenderTarget( GTVBAO_PASS_NAMES.debug, RGBAFormat );
		this._material = new NodeMaterial();
		this._material.name = GTVBAO_PASS_NAMES.ao;
		// One compiled material per variant avoids recompiling AO when switching back
		// or rebuilding a consumer; a bound keeps slider sweeps from accumulating pipelines.
		// Depth/normal node identities and primitive context flags invalidate the cache;
		// object/function entries are per-build nodes and closures, not deterministic AO inputs.
		this._materials = new Map();
		this._materialInputs = null;
		this._fragmentContext = null;
		this._logarithmicDepthBuffer = false;
		// The AO target uses LinearFilter, so consumers sampling at full resolution get
		// hardware bilinear upsampling for free when resolutionScale < 1. Note that
		// GTVBAODenoiseNode sizes itself from this texture, so denoising intentionally
		// runs at AO resolution (its radius is in AO texels) before the bilinear upscale.
		this._textureNode = passTexture( this, this._getActiveRenderTarget().texture );
		this._lastSize = { aoWidth: 0, aoHeight: 0, projectionScale: - 1, targetIsDebug: null };
		// Last drawing-buffer size fed to setSize(); the configuration
		// reconciliation re-derives AO/MIP/consumer sizes from it whenever a
		// preset knob changes, so the pipeline does not wait a frame.
		this._viewportWidth = 0;
		this._viewportHeight = 0;
		// Denoise nodes whose targets must follow the AO texture size and whose
		// lifetime is tied to this node (auto-registered by GTVBAODenoiseNode
		// wired to this node's texture/MIP source, or explicitly via
		// registerDenoiseNode).
		this._denoiseConsumers = new Set();
		this._disposed = false;
		this._reconcileConfiguration();
	}
	get resolutionScale() {
		return this._resolutionScale;
	}
	set resolutionScale( value ) {
		this._resolutionScale = value;
		// Preset switches and the GUI bind this property directly; reconcile
		// immediately instead of leaving stale AO/MIP/denoise sizes until the
		// next updateBefore. During construction the collaborators do not
		// exist yet and _reconcileConfiguration() no-ops.
		this._reconcileConfiguration();
	}
	/**
	 * Attach a GTVBAODenoiseNode so its render target is rebuilt at the AO
	 * resolution on every configuration reconciliation and released with this
	 * node. Returns an unsubscribe function.
	 */
	registerDenoiseNode( denoiseNode ) {
		this._denoiseConsumers.add( denoiseNode );
		this._syncDenoiseConsumer( denoiseNode );
		return () => this.unregisterDenoiseNode( denoiseNode );
	}
	unregisterDenoiseNode( denoiseNode ) {
		this._denoiseConsumers.delete( denoiseNode );
	}
	_syncDenoiseConsumers() {
		// Snapshot: a consumer's dispose() unregisters itself.
		for ( const denoiseNode of [ ...this._denoiseConsumers ] ) this._syncDenoiseConsumer( denoiseNode );
	}
	_syncDenoiseConsumer( denoiseNode ) {
		if ( typeof denoiseNode.syncConfiguration === 'function' ) {
			denoiseNode.syncConfiguration();
		} else if ( typeof denoiseNode.setSize === 'function' ) {
			const texture = this._textureNode?.value;
			denoiseNode.setSize( texture?.image?.width ?? 1, texture?.image?.height ?? 1 );
		}
	}
	setVariantChangeCallback( callback ) {
		this._onVariantChange = callback;
	}
	batchVariantChanges( callback ) {
		this._variantBatchDepth ++;
		try {
			return callback();
		} finally {
			this._variantBatchDepth --;
			if ( this._variantBatchDepth === 0 && this._batchedVariantNotify ) {
				const rebuild = this._batchedVariantRebuild;
				this._batchedVariantNotify = false;
				this._batchedVariantRebuild = false;
				this._markVariantDirty( rebuild );
			}
		}
	}
	_markVariantDirty( rebuildMaterial = true ) {
		// Unify sizes and lifecycle before the material rebuild and the change
		// callback: repoint the shared texture node to the active target (this
		// also publishes Red vs RGBA for r186's compile-time format inference),
		// reconcile the depth MIP chain and AO targets, refresh the upsample
		// gate and resize registered denoise targets. When a batch is open the
		// final flush reconciles once more with the fully applied preset.
		this._reconcileConfiguration();
		if ( this._variantBatchDepth > 0 ) {
			this._batchedVariantNotify = true;
			this._batchedVariantRebuild ||= rebuildMaterial;
			return;
		}
		if ( rebuildMaterial ) {
			this.needsUpdate = true;
			this._refreshMaterialFragmentNode();
		}
		if ( this._onVariantChange !== null ) this._onVariantChange();
	}
	_refreshMaterialFragmentNode() {
		if ( this._fragmentContext === null ) {
			this._material.needsUpdate = true;
			return;
		}
		const previousMaterial = this._material;
		let previousMaterialDisposed = false;
		const inputs = this._materialInputs;
		const contextSignature = getGtvbaoContextSignature( this._fragmentContext );
		if ( inputs === null || inputs.depthNode !== this.depthNode || inputs.normalNode !== this.normalNode || inputs.contextSignature !== contextSignature ) {
			for ( const material of this._materials.values() ) {
				material.dispose();
				previousMaterialDisposed ||= material === previousMaterial;
			}
			this._materials.clear();
			this._materialInputs = { depthNode: this.depthNode, normalNode: this.normalNode, contextSignature };
		}
		const key = getGtvbaoFragmentVariantKey( this, this._logarithmicDepthBuffer );
		let material = this._materials.get( key );
		if ( material !== undefined ) {
			this._materials.delete( key );
			this._materials.set( key, material );
		} else {
			material = new NodeMaterial();
			material.name = GTVBAO_PASS_NAMES.ao;
			material.fragmentNode = createGtvbaoFragmentNode( this, this._logarithmicDepthBuffer, this._fragmentContext );
			this._materials.set( key, material );
			while ( this._materials.size > MATERIAL_CACHE_LIMIT ) {
				const oldestKey = this._materials.keys().next().value;
				const oldestMaterial = this._materials.get( oldestKey );
				oldestMaterial.dispose();
				previousMaterialDisposed ||= oldestMaterial === previousMaterial;
				this._materials.delete( oldestKey );
			}
		}
		if ( previousMaterial !== material && ! previousMaterialDisposed && ! [ ...this._materials.values() ].includes( previousMaterial ) ) previousMaterial.dispose();
		this._material = material;
	}
	_getActiveRenderTarget() {
		return isGtvbaoDebugEnabled( this.debugMode.value ) ? this._debugRenderTarget : this._aoRenderTarget;
	}
	getTextureNode() {
		return this._textureNode;
	}
	// Linear-depth MIP chain at AO resolution; level 0 doubles as the depth
	// source for GTVBAODenoiseNode. Only refreshed while useDepthMips is on.
	getDepthMipNodes() {
		return this._depthPrefilter.mipTextureNodes;
	}
	/** The AO texture read at a lit fragment, upsampled by depth while enabled. */
	createDepthAwareAo( aoTexture, fragment ) {
		return createGtvbaoDepthAwareAo( this, aoTexture, fragment );
	}
	/** The same for a full-screen quad, reconstructing the fragment from the pre-pass buffers. */
	createDepthAwareAoFromBuffers( aoTexture, depthTexture, normalTexture, screenUv ) {
		return createGtvbaoDepthAwareAoFromBuffers( this, aoTexture, depthTexture, normalTexture, screenUv );
	}
	isDepthAwareUpsampleActive() {
		return this.useDepthAwareUpsample && this.useDepthMips.value && this.resolutionScale < 1;
	}
	setSize( width, height ) {
		this._viewportWidth = width;
		this._viewportHeight = height;
		this._reconcileConfiguration();
	}
	// Apply the current resolutionScale / useDepthMips / debugMode configuration
	// to every size- and lifecycle-dependent part in one synchronous step: the
	// depth MIP chain (reallocated at AO resolution or returned to its 1x1
	// placeholders with the old textures disposed), the active AO/debug render
	// target (and the inactive one shrunk to 1x1), the resolution/projection
	// uniforms, the depth-aware upsample gate and every registered denoise
	// target. It runs both from setSize/updateBefore and immediately when a
	// preset knob changes, so consumers never observe a half-switched pipeline
	// with released or mismatched textures.
	_reconcileConfiguration() {
		if ( this._disposed === true ) return;
		if ( this._depthPrefilter === undefined || this._aoRenderTarget === undefined || this._textureNode === undefined ) return;
		const width = this._viewportWidth;
		const height = this._viewportHeight;
		const renderTarget = this._getActiveRenderTarget();
		const targetIsDebug = renderTarget === this._debugRenderTarget;
		// Bind the shared texture node to the active target before any consumer
		// runs its own sync.
		this._textureNode.value = renderTarget.texture;
		this._updateUpsampleGate();
		if ( width <= 0 || height <= 0 ) {
			// No drawing-buffer size has been reported yet; targets and MIPs
			// stay at their 1x1 placeholders, but consumers follow that binding.
			this._syncDenoiseConsumers();
			return;
		}
		const aoWidth = Math.max( 1, Math.round( width * this._resolutionScale ) );
		const aoHeight = Math.max( 1, Math.round( height * this._resolutionScale ) );
		if ( this.useDepthMips.value ) this._depthPrefilter.setSize( aoWidth, aoHeight, width, height );
		else this._depthPrefilter.release();
		const projectionScale = this._camera.projectionMatrix.elements[ 5 ];
		const last = this._lastSize;
		if (
			last.aoWidth === aoWidth &&
			last.aoHeight === aoHeight &&
			last.projectionScale === projectionScale &&
			last.targetIsDebug === targetIsDebug
		) {
			this._syncDenoiseConsumers();
			return;
		}
		last.aoWidth = aoWidth;
		last.aoHeight = aoHeight;
		last.projectionScale = projectionScale;
		last.targetIsDebug = targetIsDebug;
		this._resolution.value.set( aoWidth, aoHeight );
		renderTarget.setSize( aoWidth, aoHeight );
		const inactiveRenderTarget = targetIsDebug ? this._aoRenderTarget : this._debugRenderTarget;
		if ( inactiveRenderTarget.width !== 1 || inactiveRenderTarget.height !== 1 ) inactiveRenderTarget.setSize( 1, 1 );
		this._halfProjScale.value = aoHeight * projectionScale * 0.25;
		this._textureNode.value = renderTarget.texture;
		this._syncDenoiseConsumers();
	}
	_updateUpsampleGate() {
		this._upsampleEnabled.value = this.isDepthAwareUpsampleActive() ? 1 : 0;
	}
	updateBefore( frame ) {
		const { renderer } = frame;
		_rendererState = RendererUtils.resetRendererState( renderer, _rendererState );
		const size = renderer.getDrawingBufferSize( _size );
		this.setSize( size.width, size.height );
		if ( this.useTemporalFiltering === true ) {
			const frameId = frame.frameId;
			this._temporalDirection.value = _temporalRotations[ frameId % 6 ] / 360;
			this._temporalOffset.value = _spatialOffsets[ frameId % 4 ];
		} else {
			this._temporalDirection.value = 1;
			this._temporalOffset.value = 1;
		}
		if ( this.useDepthMips.value ) this._depthPrefilter.compute( renderer );
		this._updateUpsampleGate();
		const jitterActive = this.useTemporalFiltering === true && this.isDepthAwareUpsampleActive();
		this._upsampleJitter.value = jitterActive ? this.upsampleJitter : 0;
		setGtvbaoUpsampleJitterPhase( this._upsampleJitterPhase.value, frame.frameId );
		_quadMesh.material = this._material;
		const renderTarget = this._getActiveRenderTarget();
		_quadMesh.name = renderTarget === this._debugRenderTarget ? GTVBAO_PASS_NAMES.debug : GTVBAO_PASS_NAMES.ao;
		renderer.setRenderTarget( renderTarget );
		// resetRendererState() enables autoClear, so the quad pass itself clears the
		// target via loadOp; an explicit renderer.clear() would cost an extra render pass.
		// Background pixels are discarded and keep this white (unoccluded) clear.
		renderer.setClearColor( 0xffffff, 1 );
		_quadMesh.render( renderer );
		RendererUtils.restoreRendererState( renderer, _rendererState );
	}
	setup( builder ) {
		this._logarithmicDepthBuffer = builder.renderer.logarithmicDepthBuffer === true && ! this._isOrthographicCamera;
		this._depthPrefilter.setLogarithmicDepthBuffer( this._logarithmicDepthBuffer );
		this._fragmentContext = builder.getSharedContext();
		this._refreshMaterialFragmentNode();
		return this._textureNode;
	}
	dispose() {
		if ( this._disposed ) return;
		this._disposed = true;
		// Release denoise consumers first: their targets/default noise and
		// materials reference the AO texture and depth-MIP nodes whose
		// resources are torn down below. Snapshot because a consumer's dispose
		// unregisters itself.
		const denoiseConsumers = [ ...this._denoiseConsumers ];
		this._denoiseConsumers.clear();
		for ( const denoiseNode of denoiseConsumers ) {
			if ( typeof denoiseNode.dispose === 'function' ) denoiseNode.dispose();
		}
		this._depthPrefilter.dispose();
		this._aoRenderTarget.dispose();
		this._debugRenderTarget.dispose();
		const materials = new Set( this._materials.values() );
		materials.add( this._material );
		for ( const material of materials ) material.dispose();
		this._materials.clear();
	}
}
export default GTVBAONode;
export const gtvbao = ( depthNode, normalNode, camera, options ) => new GTVBAONode( depthNode, normalNode, camera, options );
export { GTVBAO_DEBUG_MODE_OPTIONS, GTVBAO_VARIANT_LIMITS, getGtvbaoDebugVariantKey, isGtvbaoDebugEnabled, isGtvbaoTemporalJitterDebug } from './GTVBAODebugModes.js';
export { GTVBAO_SECTOR_MEASURE_OPTIONS } from './GTVBAOSectorMeasure.js';
