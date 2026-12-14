             
               
          
                            

                         
                                
                               
                                
                                

                                                                    

                                             

               
                                              
                                               
                            
                                     
  

export const PENDING_LEASE                   = { kind: "pending" };
const LEASED                  = { kind: "leased" };
const CLOSING                   = { kind: "closing" };
const CLOSED                  = { kind: "closed" };

export const deviceLeaseTransitions = {
  pending: {
    attached: (_ctx, _state)                  => LEASED,
    endRequested: (_ctx, _state)                   => CLOSING,
  },
  leased: {
    endRequested: (_ctx, state, reason)                                     =>
      reason === "timeout" ? state : CLOSING,
  },
  closing: {
    finished: (_ctx, _state)                  => CLOSED,
  },
  closed: {},
}                                                                                                                                                                                                    ;
