// Global back button wiring
(function(){
  function initBack(){
    document.querySelectorAll('.back-btn').forEach(btn=>{
      btn.addEventListener('click', ()=>{
        try{
          if(window.history && window.history.length>1) window.history.back();
          else window.location.href = 'home.html';
        }catch(e){ window.location.href = 'home.html'; }
      });
      // hide if no referrer/history
      try{ if(!(window.history && window.history.length>1)) btn.style.opacity=.45; }catch(e){}
    });
  }
  if(document.readyState==='loading') document.addEventListener('DOMContentLoaded', initBack); else initBack();
})();
