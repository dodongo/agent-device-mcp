             
                  
               
                             
                    
                       
                 
                             
                
                      
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
                                                                             

export class DeviceHostError extends Schema.TaggedError                 ()("DeviceHostError", {
  hostId: Schema.String,
  step: Schema.String,
  cause: Schema.Defect(),
}) {
           get message()         {
    return `Device host ${this.hostId} failed while ${this.step}.`;
  }
}

export class DeviceHostTimeoutError extends Schema.TaggedError                        ()(
  "DeviceHostTimeoutError",
  { hostId: Schema.String, timeoutMs: Schema.Number },
) {
           get message()         {
    return `Device host ${this.hostId} did not start agent tools within ${this.timeoutMs} ms.`;
  }
}

export class AgentDeviceStartError extends Schema.TaggedError                       ()(
  "AgentDeviceStartError",
  {
    hostId: Schema.String,
    stateDir: Schema.String,
    exitCode: Schema.NullOr(Schema.Int),
    reason: Schema.Literals([
      "daemon_lock_not_directory",
      "daemon_registration_unproven",
      "daemon_retirement_unconfirmed",
      "command_failed",
    ]),
    cause: Schema.Defect(),
  },
) {
           get message()         {
    const exit = this.exitCode === null ? "" : ` (exit code ${this.exitCode})`;
    const detail =
      this.reason === "daemon_lock_not_directory"
        ? "Daemon registration ownership could not be verified: daemon.lock is not a directory."
        : this.reason === "daemon_registration_unproven"
          ? "Daemon registration ownership could not be verified."
          : this.reason === "daemon_retirement_unconfirmed"
            ? "Daemon replacement could not be confirmed."
            : "The AgentDevice startup command failed.";
    const recovery =
      this.reason === "command_failed"
        ? `Inspect daemon diagnostics in ${this.stateDir}.`
        : `Inspect daemon.lock and daemon diagnostics in ${this.stateDir}. Stop older clients and daemons with their original CLI before manually repairing retained state.`;
    return `Agent tools failed to start${exit}. ${detail} ${recovery}`;
  }
}

                                    
                          
                                                                          
                          
 

                                      
                           
                         
                             
 

                                                       

/** Where a device is being opened from, for hosts whose devices depend on the project. */
                                    
                                              
 

                                                                                 

                                                                 
                                                                                          
                                        
                                                                         
                            
                                                              
                             
                                                                                               
                                     
 

/** Where the proxy sends a device hub request, for hosts that serve several upstreams. */
                              
                       
                                                     
                                            
 

/** Discovery and lifecycle for the devices a ready host can run. */
                                   
                               
     
                                                  
                                          
                                                                            
                                                    
                                                                                      
                                                                   
      
                        
    
     
                                                                               
                                                                             
     
                  
                       
                                
                                                                                                  
                                                                
                                                                                     
                               
                        
                                      
                                                  
                                                                                               
     
                                                                             
                                                                             
                                          
     
                            
                     
                                                                     
     
                                                                             
                                                                         
     
                                 
     
                                                                                                 
                                                                                     
     
                                                            
 

                                  
                            
     
                                                                             
                                                                              
                                                                              
                                 
     
                                  
                    
                     
                                                 
                                  
                                     
                 
                    
                                
               
                                  
                              
                                                        
                                       
      
                                                                                                  
                     
                                               
                                        
    
                                                                               
                       
                    
                            
                                         
 

                                                               
                                                                                        
                                                   
 

export class DeviceHost extends Context.Service 
             
   
                              
                                                                   
                           
                                                       
                                                                         
                                    
                               
                                                   
                           
                                                                                          
                                                                                       
                                
                                                                                          
                       
                           
                                                                                                    
      
                                                            
                                            
                                                                               
                                       
   
 ()("@dotfiles/device/DeviceHost") {}
