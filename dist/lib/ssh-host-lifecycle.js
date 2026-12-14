                                           

             
               
          
                            
                                                   

                                                  
                                                                        
  

                              
                             
                                                                                           
     
                                 
                           
                                        
                                   
      

                                                                
                                                                      

               
                                                                   
                                                                                      
                                                             
  

export const IDLE_SSH_HOST                                    = { kind: "idle" };

export const sshHostTransitions = {
  idle: {
    activating: (_ctx, _state, run, retryScope)                => ({
      kind: "active",
      run,
      retryScope,
    }),
  },
  active: {
    connected: (_ctx, state, forward, ready)                   => ({
      kind: "connected",
      run: state.run,
      forward,
      ready,
    }),
    stopped: (_ctx, _state)                       => IDLE_SSH_HOST,
  },
  connected: {
    disconnected: (_ctx, state, retryScope)                => ({
      kind: "active",
      run: state.run,
      retryScope,
    }),
  },
}                                                                    ;
