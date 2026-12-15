// Color correction (fal Movie Maker RF-EDIT W10 — ours, not upstream OpenCut).
//
// Mirrors the editor's documented -100..100 control semantics (see
// src/shared/render/color-mapping.ts / filter-graph.ts COLOR_MAPPING):
// the eq chain (brightness add, contrast/saturation multipliers, exposure as
// gamma), then temperature as normalized RGB gains (computed CPU-side from
// Kelvin), then green/magenta tint weighted at midtones, then a piecewise
// shadows/highlights curve through (0.25, shadow_point) / (0.75,
// highlight_point). All values arrive shader-ready — clamping and Kelvin
// conversion happen in TS/Rust, the shader only evaluates.
//
// The layer texture is premultiplied by opacity when effects run (see
// compositor render_layer ordering) — un/re-premultiply so color math never
// bleeds into transparent regions.

struct VertexOutput {
    @builtin(position) position: vec4f,
    @location(0) tex_coord: vec2f,
}

struct EffectUniforms {
    resolution: vec2f,
    // [temperature_gain_r, temperature_gain_g]
    direction: vec2f,
    // [brightness, contrast, saturation, gamma]
    scalars: vec4f,
    // [temperature_gain_b, tint, shadow_point, highlight_point]
    scalars2: vec4f,
}

@group(0) @binding(0) var input_texture: texture_2d<f32>;
@group(0) @binding(1) var input_sampler: sampler;
@group(1) @binding(0) var<uniform> uniforms: EffectUniforms;

fn apply_curve_channel(value: f32, shadow_point: f32, highlight_point: f32) -> f32 {
    if (value <= 0.25) {
        return value * (shadow_point / 0.25);
    }
    if (value <= 0.75) {
        return shadow_point + (value - 0.25) * ((highlight_point - shadow_point) / 0.5);
    }
    return highlight_point + (value - 0.75) * ((1.0 - highlight_point) / 0.25);
}

@fragment
fn fragment_main(input: VertexOutput) -> @location(0) vec4f {
    let source = textureSample(input_texture, input_sampler, input.tex_coord);
    let alpha = source.a;
    if (alpha <= 0.0001) {
        return source;
    }

    let brightness = uniforms.scalars.x;
    let contrast = uniforms.scalars.y;
    let saturation = uniforms.scalars.z;
    let gamma = uniforms.scalars.w;
    let temperature_gain = vec3f(uniforms.direction.x, uniforms.direction.y, uniforms.scalars2.x);
    let tint = uniforms.scalars2.y;
    let shadow_point = uniforms.scalars2.z;
    let highlight_point = uniforms.scalars2.w;

    var rgb = source.rgb / alpha;

    // eq chain: brightness -> contrast -> saturation -> gamma.
    rgb = rgb + vec3f(brightness);
    rgb = (rgb - vec3f(0.5)) * contrast + vec3f(0.5);
    let luma = dot(rgb, vec3f(0.299, 0.587, 0.114));
    rgb = mix(vec3f(luma), rgb, saturation);
    rgb = clamp(rgb, vec3f(0.0), vec3f(1.0));
    rgb = pow(rgb, vec3f(1.0 / gamma));

    // Temperature: gains normalized so 6500K = (1,1,1).
    rgb = rgb * temperature_gain;

    // Tint: green/magenta balance weighted at midtones (peak at 0.5 luma).
    let mid_luma = dot(clamp(rgb, vec3f(0.0), vec3f(1.0)), vec3f(0.299, 0.587, 0.114));
    let midtone_weight = 1.0 - abs(2.0 * mid_luma - 1.0);
    rgb.g = rgb.g + tint * midtone_weight;

    // Shadows/highlights curve, per channel.
    rgb = clamp(rgb, vec3f(0.0), vec3f(1.0));
    rgb = vec3f(
        apply_curve_channel(rgb.r, shadow_point, highlight_point),
        apply_curve_channel(rgb.g, shadow_point, highlight_point),
        apply_curve_channel(rgb.b, shadow_point, highlight_point)
    );

    rgb = clamp(rgb, vec3f(0.0), vec3f(1.0));
    return vec4f(rgb * alpha, alpha);
}
