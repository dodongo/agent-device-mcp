import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as NodeBuffer from "node:buffer";

                                           
                        
                              
                         
                                
 

export const decodeUtf8 = (
  bytes            ,
)                                                         => ({
  text: Buffer.from(bytes).toString("utf8"),
  invalidUtf8: !NodeBuffer.isUtf8(bytes),
});

                        
                       
                         
                              
 

                                      
                                                
                                         
 

const collectUint8StreamChunks =    (input                            ) => {
  const maxBytes = input.maxBytes ?? Number.POSITIVE_INFINITY;

  return input.stream.pipe(
    Stream.runFold(
      ()               => ({
        chunks: [],
        bytes: 0,
        truncated: false,
      }),
      (state, chunk)               => {
        // Keep draining after truncation; killing a child on Windows can invoke expensive taskkill.
        if (state.truncated) {
          return state;
        }

        const remainingBytes = maxBytes - state.bytes;
        if (remainingBytes <= 0) {
          return {
            ...state,
            truncated: true,
          };
        }

        const nextChunk =
          chunk.byteLength > remainingBytes ? chunk.slice(0, remainingBytes) : chunk;
        state.chunks.push(nextChunk);
        const bytes = state.bytes + nextChunk.byteLength;
        const truncated = chunk.byteLength > remainingBytes;

        return {
          chunks: state.chunks,
          bytes,
          truncated,
        };
      },
    ),
  );
};

export const collectUint8StreamText =    (
  input                                                                                       ,
)                                             =>
  collectUint8StreamChunks(input).pipe(
    Effect.map(({ chunks, bytes, truncated }) => {
      const decoded = decodeUtf8(Buffer.concat(chunks, bytes));
      const marker = input.truncatedMarker ?? "";
      return {
        text: truncated ? decoded.text + marker : decoded.text,
        bytes,
        truncated,
        invalidUtf8: decoded.invalidUtf8,
      };
    }),
  );
