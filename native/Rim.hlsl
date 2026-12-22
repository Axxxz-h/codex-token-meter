// WPF pixel shader. The source contains only a narrow band OUTSIDE the pill.
// Project each point of its inner bevel along the rounded rectangle's normal.
sampler2D outside : register(s1);
float2 size : register(c0);
float2 sampledSize : register(c1); // zero when local sampling is off

float2 uvScale : register(c2); // occupied part of the reusable texture

float4 main(float2 uv : TEXCOORD) : COLOR
{
    float2 p = (uv - 0.5) * size;
    float2 q = abs(p) - size * 0.5 + 34;
    float2 corner = max(q, 0);
    float len = length(corner);
    float depth = 34 - len - min(max(q.x, q.y), 0);
    [branch] if (depth >= 6 || depth < -0.15) return 0;
    float2 n = sign(p) * corner / max(len, 0.001);
    float mask = smoothstep(-0.15, 0.9, depth) * (1 - smoothstep(2.8, 6, depth));
    float s = saturate(1 - depth / 6);
    float cosI = sqrt(saturate(1 - s * s));
    float3 sinT = s / float3(1.46, 1.51, 1.57);
    float3 cosT = sqrt(1 - sinT * sinT);
    float3 slope = (s * cosT - cosI * sinT) / max(0.01, cosI * cosT + s * sinT);
    float3 offset = depth + 2.9 + 6.4 * slope;
    // Keep rounded corners circular between asynchronous reads. Only stretch
    // the straight parts when the shell changes size during an animation.
    float live = step(1, sampledSize.x);
    float2 prev = lerp(size, sampledSize, live);
    float2 straight = max(size * 0.5 - 34, 0);
    float2 extent = max(prev * 0.5 - 34, 0);
    float2 ratio = saturate(abs(p) / max(straight, 0.001));
    float2 mapped = sign(p) * (ratio * extent + corner);
    float2 base = (0.5 + mapped / (prev + 24)) * uvScale;
    float2 normal = n / (prev + 24) * uvScale;
    float3 rgb = float3(tex2Dlod(outside, float4(base + normal * offset.r, 0, 0)).r,
                        tex2Dlod(outside, float4(base + normal * offset.g, 0, 0)).g,
                        tex2Dlod(outside, float4(base + normal * offset.b, 0, 0)).b);
    float3 wave = sin(0.52 + dot(p, float2(0.019, 0.024)) - dot(n, float2(0.019, 0.024)) * 14 * slope);
    float3 ribbon = 1 / (1 + 16 * wave * wave);
    float ink = mask * lerp(s*s * (0.16 + 0.28*ribbon.g), 0.86, live);
    rgb = lerp(lerp(float3(0.27,0.41,0.63), 1, ribbon), rgb, live);
    float light = pow(abs(dot(n, float2(0.55, 0.83))), 3);
    float rim = mask * (0.08 + 0.45 * light * s * s);
    float3 glint = lerp(float3(0.48, 0.72, 1), float3(1, 0.95, 0.87), saturate(n.y * 0.5 + 0.5));
    // Premultiplied output: the entire interior remains alpha zero.
    return float4(rgb * ink * (1 - rim) + glint * rim, ink * (1 - rim) + rim);
}
